'use strict';

// "Round totals down to a whole pound" (orders/orderRounding.js): a shopper's
// order drops its piastres when the store asks for it, the parts still add up,
// and an edit rounds the new total again.

const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const contact = { fullName: 'Round Buyer', phone: '01055554321' };

async function store({ round, price = 19975 }) {
  const ctx = await setupWorkspaceWithProduct({ price, stock: 50 });
  const H = bearer(ctx.auth.accessToken);
  const base = `/api/v1/workspaces/${ctx.workspace.id}`;
  if (round) await request(app).patch(base).set(H).send({ settings: { checkout_settings: { round_total: true } } }).expect(200);
  return { ...ctx, H, base };
}

async function buy(ctx, quantity = 1) {
  const res = await request(app)
    .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
    .set('Idempotency-Key', `rd-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({ item: { variantId: ctx.variant.id, quantity }, contact, paymentMethod: 'cod' });
  if (res.status !== 201) throw new Error(`checkout: ${res.status} ${JSON.stringify(res.body)}`);
  return db.Order.findByPk(res.body.order.id);
}

const roundings = (order) => (order.discountsSnapshot || []).filter((d) => d.kind === 'rounding');
const addsUp = (order) =>
  expect(Number(order.subtotalAmount) - Number(order.discountAmount) + Number(order.shippingAmount) + Number(order.taxAmount)).toBe(Number(order.totalAmount));

describe('orders of a store that rounds its totals', () => {
  it('drop their piastres, kept as a discount of its own', async () => {
    const order = await buy(await store({ round: true }));
    expect(Number(order.totalAmount) % 100).toBe(0);
    const [cut] = roundings(order);
    expect(cut.amount).toBeGreaterThan(0);
    expect(Number(order.discountAmount)).toBe(cut.amount);
    addsUp(order);
  });

  it('are rounded again after an edit, not on top of the first rounding', async () => {
    const ctx = await store({ round: true });
    const order = await buy(ctx);
    const other = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { price: 5030, stock: 10 });
    await request(app)
      .put(`${ctx.base}/orders/${order.id}/items`)
      .set(ctx.H)
      .send({ items: [{ variantId: ctx.variant.id, quantity: 1 }, { variantId: other.variant.id, quantity: 1 }] })
      .expect(200);
    const after = await db.Order.findByPk(order.id);
    expect(Number(after.subtotalAmount)).toBe(19975 + 5030);
    expect(roundings(after)).toHaveLength(1);
    expect(Number(after.totalAmount) % 100).toBe(0);
    addsUp(after);
  });

  it('are left as they are in a store that did not ask, and when staff place them', async () => {
    const off = await store({ round: false });
    const plain = await buy(off);
    expect(roundings(plain)).toHaveLength(0);
    expect(Number(plain.totalAmount) - Number(plain.shippingAmount) - Number(plain.taxAmount)).toBe(19975);

    const on = await store({ round: true });
    const res = await request(app)
      .post(`${on.base}/orders`)
      .set(on.H)
      .set('Idempotency-Key', `rs-${Date.now()}`)
      .send({ items: [{ variantId: on.variant.id, quantity: 1 }], contact, shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 St' }, paymentMethod: 'cod' })
      .expect(201);
    expect(roundings(await db.Order.findByPk(res.body.order.id))).toHaveLength(0);
  });

  it('never fall to nothing', () => {
    const { cut, enabled, split } = require('../../src/modules/orders/orderRounding');
    expect([99, 100, 199, 0].map(cut)).toEqual([0, 0, 99, 0]);
    expect(enabled(null)).toBe(false);
    expect(split([{ kind: 'rounding', amount: 30 }, { kind: 'bundle' }])).toEqual({ rest: [{ kind: 'bundle' }], amount: 30 });
  });
});
