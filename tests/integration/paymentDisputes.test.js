'use strict';

// Payment disputes (modules/paymentDisputes): chargebacks the merchant records
// from the gateway's dashboard, behind STORE_FEATURES payment_disputes; the
// order's timeline; and the Analytics reports and card that count them.

const crypto = require('crypto');
const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');

const FEATURES = ['payment_disputes', 'analytics_board'];
const ORIGINAL_FEATURES = [...env.storeFeatures];
const switchOn = () => env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES, ...FEATURES);
beforeAll(switchOn);
afterAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
});

const DAY = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY);
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

let ctx;
const api = (method, path, token = ctx.token) => request(app)[method](`/api/v1/workspaces/${ctx.workspace.id}${path}`).set(bearer(token));

/** A card order paid through Paymob: the order and its captured payment. */
async function paidOrder({ amount = null, at = ago(1) } = {}) {
  const res = await api('post', '/orders')
    .set('Idempotency-Key', `dispute-${crypto.randomUUID()}`)
    .send({
      items: [{ variantId: ctx.variant.id, quantity: 1 }],
      contact: { fullName: 'Dispute Buyer', phone: `0101${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}` },
      shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 Dispute St' },
      paymentMethod: 'card',
    });
  if (res.status !== 201) throw new Error(`order: ${res.status} ${JSON.stringify(res.body)}`);
  const order = res.body.order;
  const payment = await db.Payment.create({
    workspaceId: ctx.workspace.id,
    orderId: order.id,
    providerCode: 'paymob',
    status: 'captured',
    amount: amount || Number(order.totalAmount),
    currency: order.currency,
    mode: 'live',
    paidAt: at,
  });
  return { order, payment };
}

const open = (body) => api('post', '/payment-disputes').send(body);

beforeEach(async () => {
  switchOn();
  const setup = await setupWorkspaceWithProduct({ price: 20000 });
  ctx = { ...setup, token: setup.auth.accessToken };
});

describe('/payment-disputes', () => {
  it('answers 404 FEATURE_UNAVAILABLE while the feature is off', async () => {
    env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
    const res = await api('get', '/payment-disputes');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
  });

  it("records a dispute on the order's online payment, and the order's timeline says it opened", async () => {
    const { order, payment } = await paidOrder();
    const res = await open({ orderId: order.id, amount: 15000, reason: 'fraudulent', respondBy: '2027-01-05', note: 'Bank letter on file' });
    expect(res.status).toBe(201);
    expect(res.body.dispute).toMatchObject({
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentId: payment.id,
      providerCode: 'paymob',
      amount: 15000,
      currency: order.currency,
      reason: 'fraudulent',
      status: 'needs_response',
      respondBy: '2027-01-05',
      closedAt: null,
      note: 'Bank letter on file',
      recordedBy: { id: ctx.auth.userId },
    });
    expect(res.body.dispute.statusHistory).toEqual([expect.objectContaining({ status: 'needs_response', userId: ctx.auth.userId })]);

    const timeline = await api('get', `/orders/${order.id}/timeline`);
    expect(timeline.body.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'audit', data: expect.objectContaining({ action: 'order.dispute_opened', after: expect.objectContaining({ amount: 15000 }) }) })])
    );
  });

  it('refuses more than was paid, a payment of another order, and a second open dispute', async () => {
    const { order } = await paidOrder({ amount: 10000 });
    const other = await paidOrder();
    expect((await open({ orderId: order.id, amount: 10001, reason: 'other' })).status).toBe(422);
    expect((await open({ orderId: order.id, paymentId: other.payment.id, amount: 100, reason: 'other' })).status).toBe(422);
    expect((await open({ orderId: order.id, amount: 100, reason: 'stolen' })).status).toBe(422);
    expect((await open({ orderId: order.id, amount: 10000, reason: 'duplicate' })).status).toBe(201);
    const again = await open({ orderId: order.id, amount: 100, reason: 'duplicate' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('DISPUTE_ALREADY_OPEN');
  });

  it('asks for the provider when the order has no online payment, and never reaches another store', async () => {
    const { order } = await paidOrder();
    await db.Payment.update({ status: 'failed' }, { where: { orderId: order.id } });
    expect((await open({ orderId: order.id, amount: 100, reason: 'not_received' })).status).toBe(422);
    const res = await open({ orderId: order.id, amount: 100, reason: 'not_received', providerCode: 'kashier' });
    expect(res.status).toBe(201);
    expect(res.body.dispute).toMatchObject({ paymentId: null, providerCode: 'kashier' });

    const stranger = await setupWorkspaceWithProduct();
    const theirs = (method, path) => request(app)[method](`/api/v1/workspaces/${stranger.workspace.id}${path}`).set(bearer(stranger.auth.accessToken));
    expect((await theirs('post', '/payment-disputes').send({ orderId: order.id, amount: 100, reason: 'other', providerCode: 'paymob' })).status).toBe(404);
    expect((await theirs('get', `/payment-disputes/${res.body.dispute.id}`)).status).toBe(404);
    expect((await theirs('get', '/payment-disputes')).body.disputes).toEqual([]);
  });

  it('closes on won, lost or accepted, keeps every status, and reopens', async () => {
    const { order } = await paidOrder();
    const { id } = (await open({ orderId: order.id, amount: 5000, reason: 'not_as_described' })).body.dispute;
    const patch = (body) => api('patch', `/payment-disputes/${id}`).send(body);

    const review = await patch({ status: 'under_review', note: 'Evidence sent' });
    expect(review.body.dispute).toMatchObject({ status: 'under_review', closedAt: null, note: 'Evidence sent' });
    const lost = await patch({ status: 'lost' });
    expect(lost.body.dispute.closedAt).not.toBeNull();
    const reopened = await patch({ status: 'needs_response', respondBy: '2027-02-01' });
    expect(reopened.body.dispute).toMatchObject({ status: 'needs_response', closedAt: null, respondBy: '2027-02-01' });
    const won = await patch({ status: 'won' });
    expect(won.body.dispute.statusHistory.map((h) => h.status)).toEqual(['needs_response', 'under_review', 'lost', 'needs_response', 'won']);
    expect((await patch({})).status).toBe(422);

    const actions = (await api('get', `/orders/${order.id}/timeline`)).body.events.filter((e) => e.type === 'audit').map((e) => e.data.action);
    expect(actions).toEqual(expect.arrayContaining(['order.dispute_opened', 'order.dispute_lost', 'order.dispute_reopened', 'order.dispute_won']));
    // A note or a step inside the gateway is not a line on the order.
    expect(actions).not.toContain('payment_dispute.update');
  });

  it('lists by status and by the day it was opened, a page at a time', async () => {
    const a = await paidOrder();
    const b = await paidOrder();
    const c = await paidOrder();
    const first = (await open({ orderId: a.order.id, amount: 100, reason: 'other', openedAt: ago(10).toISOString() })).body.dispute;
    const second = (await open({ orderId: b.order.id, amount: 200, reason: 'other', openedAt: ago(3).toISOString() })).body.dispute;
    const third = (await open({ orderId: c.order.id, amount: 300, reason: 'other', openedAt: ago(1).toISOString() })).body.dispute;
    await api('patch', `/payment-disputes/${second.id}`).send({ status: 'won' });

    const ids = async (query) => (await api('get', '/payment-disputes').query(query)).body.disputes.map((d) => d.id);
    expect(await ids({})).toEqual([third.id, second.id, first.id]);
    expect(await ids({ status: 'open' })).toEqual([third.id, first.id]);
    expect(await ids({ status: 'won' })).toEqual([second.id]);
    expect(await ids({ from: ago(5).toISOString(), to: ago(2).toISOString() })).toEqual([second.id]);
    expect(await ids({ orderId: a.order.id })).toEqual([first.id]);

    const page = (await api('get', '/payment-disputes').query({ limit: 2 })).body;
    expect(page.disputes.map((d) => d.id)).toEqual([third.id, second.id]);
    expect(await ids({ limit: 2, before: page.nextBefore })).toEqual([first.id]);
    expect((await api('get', '/payment-disputes').query({ status: 'closed' })).status).toBe(422);
  });

  it('is read with orders.view and written with refunds.manage', async () => {
    const { order } = await paidOrder();
    const { id } = (await open({ orderId: order.id, amount: 100, reason: 'other' })).body.dispute;
    const operator = await addMemberWithRole(ctx.token, ctx.workspace.id, 'order_operator', 'Operator');
    const accountant = await addMemberWithRole(ctx.token, ctx.workspace.id, 'accountant', 'Accountant');
    const editor = await addMemberWithRole(ctx.token, ctx.workspace.id, 'editor', 'Editor');

    expect((await api('get', '/payment-disputes', operator.accessToken)).status).toBe(200);
    expect((await api('patch', `/payment-disputes/${id}`, operator.accessToken).send({ status: 'won' })).status).toBe(403);
    expect((await api('get', `/payment-disputes/${id}`, editor.accessToken)).status).toBe(403);
    expect((await api('patch', `/payment-disputes/${id}`, accountant.accessToken).send({ status: 'won' })).status).toBe(200);
  });
});

describe('disputes in Analytics', () => {
  const report = async (name, query) => (await api('get', `/analytics/reports/list/${name}`).query(query)).body.report;
  const week = () => ({ from: ago(7).toISOString(), to: new Date().toISOString() });

  async function seed() {
    const paid = await Promise.all([paidOrder({ amount: 10000 }), paidOrder({ amount: 10000 }), paidOrder({ amount: 10000 }), paidOrder({ amount: 10000 })]);
    const make = async ({ order }, body) => (await open({ orderId: order.id, ...body })).body.dispute;
    const fraud = await make(paid[0], { amount: 4000, reason: 'fraudulent', openedAt: ago(2).toISOString() });
    const lost = await make(paid[1], { amount: 3000, reason: 'fraudulent', openedAt: ago(2).toISOString() });
    const accepted = await make(paid[2], { amount: 2000, reason: 'duplicate', openedAt: ago(1).toISOString() });
    // Opened before the week, won inside it.
    const won = await make(paid[3], { amount: 1000, reason: 'not_received', openedAt: ago(20).toISOString() });
    for (const [d, status] of [
      [lost, 'lost'],
      [accepted, 'accepted'],
      [won, 'won'],
    ]) {
      await api('patch', `/payment-disputes/${d.id}`).send({ status });
    }
    return { fraud, paid };
  }

  it('counts disputes opened, won and lost, each on its own day', async () => {
    await seed();
    const { totals, columns } = await report('disputes_over_time', week());
    expect(columns.map((c) => c.key)).toEqual(['bucket', 'opened', 'disputedAmount', 'wonDisputes', 'lostDisputes', 'lostAmount']);
    // Accepted is lost: the money stays taken.
    expect(totals).toMatchObject({ opened: 3, disputedAmount: 9000, wonDisputes: 1, lostDisputes: 2, lostAmount: 5000 });
  });

  it('splits the disputes opened in the dates by reason, as each stands today', async () => {
    await seed();
    const { rows } = await report('disputes_by_reason', week());
    expect(rows).toEqual([
      { disputeReason: 'fraudulent', disputes: 2, disputedAmount: 7000, wonDisputes: 0, lostDisputes: 1, lostAmount: 3000 },
      { disputeReason: 'duplicate', disputes: 1, disputedAmount: 2000, wonDisputes: 0, lostDisputes: 1, lostAmount: 2000 },
    ]);
  });

  it('leaves test orders out of the reports', async () => {
    const { paid } = await seed();
    await db.Order.update({ isTest: true }, { where: { id: paid[0].order.id } });
    expect((await report('disputes_over_time', week())).totals).toMatchObject({ opened: 2, disputedAmount: 5000 });
  });

  it('answers the board card: open disputes today, and the disputed share of what was paid online', async () => {
    await seed();
    const res = await api('get', '/analytics/reports/board').query(week());
    expect(res.status).toBe(200);
    // Four payments of 10000 in the week; 9000 of it disputed in the week; one dispute still open.
    expect(res.body.report.disputes).toMatchObject({ open: 1, openAmount: 4000, opened: 3, disputedAmount: 9000, paidOnline: 40000, disputeRate: 22.5 });
    expect(res.body.report.disputes.previous).toMatchObject({ opened: 0, disputedAmount: 0, disputeRate: null });

    env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES, 'analytics_board');
    expect((await api('get', '/analytics/reports/board').query(week())).body.report.disputes).toBeNull();
  });

  it('keeps the amounts of the board card to them too: the rest of the board is still theirs', async () => {
    await seed();
    const role = await db.Role.create({ workspaceId: ctx.workspace.id, key: 'watcher', name: 'Watcher', permissions: ['analytics.view'] });
    const { accessToken } = await addMemberWithRole(ctx.token, ctx.workspace.id, role.key);
    const res = await request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/analytics/reports/board`).query(week()).set({ Authorization: `Bearer ${accessToken}` });
    expect(res.status).toBe(200);
    expect(res.body.report.disputes).toBeNull();
  });

  it('keeps the reports to the roles that may see payments', async () => {
    const { accessToken } = await addMemberWithRole(ctx.token, ctx.workspace.id, 'accountant');
    const status = async (name) => (await api('get', `/analytics/reports/list/${name}`, accessToken).query(week())).status;
    expect(await status('disputes_by_reason')).toBe(200);
    await db.Role.update({ permissions: ['analytics.view'] }, { where: { workspaceId: ctx.workspace.id, key: 'accountant' } });
    expect(await status('disputes_by_reason')).toBe(403);
    expect(await status('disputes_over_time')).toBe(403);
  });
});
