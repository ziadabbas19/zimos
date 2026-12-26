'use strict';

// Reads that answer the same with less work: the customers list takes the
// orders of the contacts it shows, the inbox badges count open conversations,
// the sales totals are the days' sums, and one request reads its store once.

const crypto = require('crypto');
const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const contacts = require('../../src/modules/contacts/contactService');
const { listConversations } = require('../../src/modules/whatsapp/inboxService');
const { getOverview } = require('../../src/modules/analytics/overviewService');
const { quote } = require('../../src/modules/shipping/shippingQuoteService');
const whatsappCloud = require('../../src/modules/whatsapp/whatsappCloud');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });

async function buy(ctx, { phone, quantity = 1, province = 'Giza' }) {
  const res = await request(app)
    .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
    .set('Idempotency-Key', `lr-${crypto.randomUUID()}`)
    .send({
      item: { variantId: ctx.variant.id, quantity },
      contact: { fullName: `Buyer ${phone}`, phone },
      shippingAddress: { country: 'EG', province, city: 'City', addressLine: '1 Test Street' },
      paymentMethod: 'cod',
    });
  if (res.status !== 201) throw new Error(`checkout: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.order;
}

/** Two buyers (one twice, one cancelled) and two leads. */
async function storeWithContacts() {
  const ctx = await setupWorkspaceWithProduct({ price: 1000, stock: 50 });
  await buy(ctx, { phone: '01011111111' });
  await buy(ctx, { phone: '01011111111', quantity: 3, province: 'Cairo' });
  const dropped = await buy(ctx, { phone: '01022222222' });
  await db.Order.update({ cancelledAt: new Date() }, { where: { id: dropped.id } });
  for (const phone of ['01033333333', '01044444444']) {
    const res = await request(app)
      .post(`/api/v1/workspaces/${ctx.workspace.id}/contacts`)
      .set(bearer(ctx.auth.accessToken))
      .send({ fullName: `Lead ${phone}`, phone });
    if (res.status !== 201) throw new Error(`contact: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return ctx;
}

afterEach(() => jest.restoreAllMocks());

describe('the customers list', () => {
  // A rule on the orders every contact meets: the same contacts, worked out from every order of the store.
  const everyone = { rules: { minOrders: 0 } };

  it('says the same as the reading over every order, page by page', async () => {
    const ctx = await storeWithContacts();
    const wid = ctx.workspace.id;
    const whole = await contacts.listContacts(wid, everyone);
    const light = await contacts.listContacts(wid, {});
    expect(light).toEqual(whole);
    expect(light).toMatchObject({ total: 4, customers: 2, leads: 2 });
    const twice = light.contacts.find((c) => c.ordersCount === 2);
    expect(twice).toMatchObject({ type: 'customer', totalSpent: '4000', governorate: 'Cairo' });

    const seen = [];
    let cursor;
    do {
      const page = await contacts.listContacts(wid, { limit: 1, cursor });
      seen.push(...page.contacts);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(whole.contacts);
  });

  it('still filters by what the orders say, and one contact opens with its own numbers', async () => {
    const ctx = await storeWithContacts();
    const wid = ctx.workspace.id;
    const buyers = await contacts.listContacts(wid, { type: 'customer' });
    expect(buyers.contacts).toHaveLength(2);
    expect(buyers).toMatchObject({ total: 2, leads: 0 });
    for (const shown of buyers.contacts) expect((await contacts.getContact(wid, shown.id)).contact).toEqual(shown);
  });
});

it('the funnels list says how many steps each has', async () => {
  const ctx = await setupWorkspaceWithProduct();
  const base = `/api/v1/workspaces/${ctx.workspace.id}/funnels`;
  const H = bearer(ctx.auth.accessToken);
  const made = [];
  for (const name of ['One', 'Two']) made.push((await request(app).post(base).set(H).send({ name })).body.funnel);
  const before = (await request(app).get(base).set(H)).body.funnels;
  expect(before.map((f) => f.name)).toEqual(['One', 'Two']);
  await db.FunnelStep.create({ workspaceId: ctx.workspace.id, funnelId: made[1].id, key: 'extra', stepType: 'landing', name: 'Extra', builderData: {} });
  const after = (await request(app).get(base).set(H)).body.funnels;
  expect(after[0].stepCount).toBe(before[0].stepCount);
  expect(after[1].stepCount).toBe(before[1].stepCount + 1);
  for (const funnel of after) {
    const steps = (await request(app).get(`${base}/${funnel.id}/steps`).set(H)).body.steps;
    expect(steps).toHaveLength(funnel.stepCount);
  }
});

it('the inbox badges count the open conversations only', async () => {
  const ctx = await setupWorkspaceWithProduct();
  const wid = ctx.workspace.id;
  const userId = ctx.auth.user.id;
  const row = (n, extra) => ({ workspaceId: wid, phoneNormalized: `2010000000${n}`, lastMessageAt: new Date(), ...extra });
  await db.WhatsappConversation.bulkCreate([
    row(1, { status: 'open', unreadCount: 2 }),
    row(2, { status: 'open', unreadCount: 0, assignedToUserId: userId }),
    row(3, { status: 'closed', unreadCount: 5, assignedToUserId: userId }),
  ]);
  const all = await listConversations(wid, userId);
  expect(all.conversations).toHaveLength(3);
  expect(all.counts).toEqual({ open: 2, mine: 1, unread: 1 });
});

describe('the sales totals', () => {
  it('are the sums of their days', async () => {
    const ctx = await storeWithContacts();
    const { metrics, series } = await getOverview(ctx.workspace.id, {});
    expect(metrics).toMatchObject({ orders: { value: 3, previous: 0 }, sales: { value: 5000 }, averageOrderValue: { value: 1667 } });
    expect(series.reduce((sum, d) => sum + d.orders, 0)).toBe(3);
    // The cancelled one is in total sales, and off net sales.
    expect(metrics).toMatchObject({ cancelledSales: { value: 1000 }, returnedSales: { value: 0 }, refunds: { value: 0 }, netSales: { value: 4000 } });
    expect(series.reduce((sum, d) => sum + d.sales, 0)).toBe(5000);
    expect(series.reduce((sum, d) => sum + d.netSales, 0)).toBe(4000);
  });

  it('are zeros for a store with no orders', async () => {
    const ctx = await setupWorkspaceWithProduct();
    const { metrics } = await getOverview(ctx.workspace.id, {});
    for (const key of ['orders', 'sales', 'netSales', 'newOrders', 'averageOrderValue']) expect(metrics[key]).toEqual({ value: 0, previous: 0 });
  });
});

it('a quote for a store already read does not read it again, and says the same', async () => {
  const ctx = await setupWorkspaceWithProduct({ price: 1000, stock: 10 });
  const args = { country: 'EG', region: null, items: [{ variantId: ctx.variant.id, quantity: 2 }] };
  const alone = await quote(ctx.workspace.id, args);
  const workspace = await db.Workspace.findByPk(ctx.workspace.id);
  const reads = jest.spyOn(db.Workspace, 'findByPk');
  expect(await quote(ctx.workspace.id, { ...args, workspace })).toEqual(alone);
  const settingsReads = reads.mock.calls.filter(([, options]) => !options || !options.attributes || options.attributes.includes('settings'));
  expect(settingsReads).toHaveLength(0);
});

it("a product page reads the variants of every combo's products once", async () => {
  env.combos.enabled = true;
  try {
    const ctx = await setupWorkspaceWithProduct({ price: 1000, stock: 10 });
    const other = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { price: 2000, stock: 10 });
    for (const priceValue of [2500, 2700]) {
      const res = await request(app)
        .post(`/api/v1/workspaces/${ctx.workspace.id}/combos`)
        .set(bearer(ctx.auth.accessToken))
        .send({
          name: `Combo ${priceValue}`,
          status: 'active',
          items: [
            { productId: ctx.product.id, variantId: ctx.variant.id, quantity: 1 },
            { productId: other.product.id, variantId: other.variant.id, quantity: 1 },
          ],
          pricingMode: 'fixed_price',
          priceValue,
        });
      expect(res.status).toBe(201);
    }
    const reads = jest.spyOn(db.ProductVariant, 'findAll');
    const shown = await require('../../src/modules/combos/comboService').forProduct(ctx.workspace.id, ctx.product.id);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(shown.map((c) => c.price)).toEqual([
      { full: 3000, total: 2500, saving: 500 },
      { full: 3000, total: 2700, saving: 300 },
    ]);
    expect(shown.every((c) => c.available && c.items.every((i) => i.variants.length === 1))).toBe(true);
  } finally {
    env.combos.enabled = false;
  }
});

it('a WhatsApp call gives up in time and says so', async () => {
  const fetched = jest.spyOn(global, 'fetch').mockImplementation(async (url, { signal }) => {
    expect(signal).toBeInstanceOf(AbortSignal);
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  });
  await expect(whatsappCloud.sendText('1', 'token', '201000000000', 'hi')).rejects.toMatchObject({
    code: 'WHATSAPP_UNREACHABLE',
    message: 'Could not reach WhatsApp: timed out',
  });
  expect(fetched).toHaveBeenCalledTimes(1);
});
