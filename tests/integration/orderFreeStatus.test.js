'use strict';

// STORE_FEATURES free_order_status: while no shipping company holds an order,
// the merchant moves it to any stage from any other. Stock, the shipment and
// the history follow; off, or booked with a courier, the stage table stands.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const env = require('../../src/config/env');
const db = require('../../src/db/models');
const { insertShipment } = require('../../src/modules/orders/shipmentLifecycle');

const FEATURE = 'free_order_status';
const ALL = ['pending_confirmation', 'needs_follow_up', 'ready_to_ship', 'shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned', 'cancelled'];
const ADDRESS = { country: 'EG', province: 'القاهرة (Cairo)', city: 'مدينة نصر', addressLine: '5 شارع عباس العقاد' };

let phoneSeq = 0;
const nextPhone = () => `0104${String(7000000 + (phoneSeq += 1)).padStart(7, '0')}`;

beforeEach(() => env.storeFeatures.push(FEATURE));
afterEach(() => env.storeFeatures.splice(env.storeFeatures.indexOf(FEATURE), 1));

async function setup(stock = 50) {
  const { auth, workspace, variant } = await setupWorkspaceWithProduct({ price: 10000, stock });
  const H = { Authorization: `Bearer ${auth.accessToken}` };
  const api = (method, path) => request(app)[method](`/api/v1/workspaces/${workspace.id}${path}`).set(H);
  return { ws: workspace.id, variant, api };
}

async function place(ctx, quantity = 2) {
  const res = await ctx
    .api('post', '/orders')
    .set('Idempotency-Key', `fs-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({ items: [{ variantId: ctx.variant.id, quantity }], contact: { fullName: 'Free Buyer', phone: nextPhone() }, shippingAddress: ADDRESS, paymentMethod: 'cod' });
  if (res.status !== 201) throw new Error(`order failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.order.id;
}

const move = (ctx, id, status, extra = {}) => ctx.api('patch', `/orders/${id}/status`).send({ status, ...extra });
const reserved = async (ctx) => (await db.ProductVariant.findByPk(ctx.variant.id)).reservedStock;
const history = async (id) => (await db.OrderStatusHistory.findAll({ where: { orderId: id }, order: [['id', 'ASC']] })).map((r) => r.toStatus);

describe('an order no shipping company holds', () => {
  it('goes from every stage to every other, holding its stock unless it is cancelled', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    let at = 'pending_confirmation';
    // Every ordered pair of stages once, through a walk that returns to each start.
    for (const from of ALL) {
      for (const to of ALL.filter((s) => s !== from)) {
        for (const next of [from, to].filter((s, i) => i === 1 || s !== at)) {
          const res = await move(ctx, id, next);
          expect({ from: at, to: next, status: res.status, code: res.body.error && res.body.error.code }).toEqual({ from: at, to: next, status: 200, code: undefined });
          expect(res.body.order.stage).toBe(next);
          expect([...res.body.order.nextStages].sort()).toEqual(ALL.filter((s) => s !== next).sort());
          expect(await reserved(ctx)).toBe(next === 'cancelled' ? 0 : 2);
          at = next;
        }
      }
    }
  }, 120000);

  it('writes one row of the history for a move of several steps, with the reason', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await move(ctx, id, 'delivered');
    await move(ctx, id, 'cancelled', { reason: 'Written by mistake' });
    await move(ctx, id, 'shipped');
    expect(await history(id)).toEqual(['pending_confirmation', 'delivered', 'cancelled', 'shipped']);
    const cancelled = await db.OrderStatusHistory.findOne({ where: { orderId: id, toStatus: 'cancelled' } });
    expect(cancelled).toMatchObject({ reason: 'Written by mistake', actorType: 'user' });
  });

  it('forgets a delivery that did not happen, on the same parcel', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await move(ctx, id, 'delivered', { carrierCode: 'Ahmed' });
    const back = await move(ctx, id, 'shipped');
    expect(back.body.order.fulfillmentState).toBe('partially_fulfilled');
    expect(back.body.order.shipments).toHaveLength(1);
    expect(back.body.order.shipments[0]).toMatchObject({ status: 'in_transit', deliveredAt: null, carrierCode: 'Ahmed' });

    const ready = await move(ctx, id, 'ready_to_ship');
    expect(ready.body.order).toMatchObject({ stage: 'ready_to_ship', fulfillmentState: 'unfulfilled', confirmationState: 'confirmed' });
    expect(ready.body.order.shipments[0].status).toBe('cancelled');
  });

  it('leaves the order as it was when a step is refused', async () => {
    const ctx = await setup(2);
    const id = await place(ctx);
    await move(ctx, id, 'cancelled');
    await place(ctx); // the last two pieces are sold to someone else
    const res = await move(ctx, id, 'delivered');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
    const order = (await ctx.api('get', `/orders/${id}`)).body.order;
    expect(order).toMatchObject({ stage: 'cancelled', confirmationState: 'rejected', fulfillmentState: 'unfulfilled' });
    expect(order.shipments).toHaveLength(0);
    expect(await history(id)).toEqual(['pending_confirmation', 'cancelled']);
  });

  it('does not turn an unpaid online order into a paid one', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await db.Order.update({ paymentMethod: 'card' }, { where: { id } });
    const order = (await ctx.api('get', `/orders/${id}`)).body.order;
    expect(order.stage).toBe('awaiting_payment');
    expect(order.nextStages).toEqual(['shipped', 'out_for_delivery', 'delivery_failed', 'delivered', 'returned', 'cancelled']);
    expect((await move(ctx, id, 'ready_to_ship')).status).toBe(409);

    const delivered = await move(ctx, id, 'delivered');
    expect(delivered.body.order).toMatchObject({ stage: 'delivered', financialState: 'pending' });
    expect((await move(ctx, id, 'awaiting_payment')).body.order.stage).toBe('awaiting_payment');
  });

  it('is not cancelled later for an online payment that never came', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await db.Order.update({ paymentMethod: 'card', paymentExpiresAt: new Date(Date.now() - 1000) }, { where: { id } });
    expect((await move(ctx, id, 'delivered')).status).toBe(200);
    expect(await require('../../src/modules/payments/onlinePaymentService').expireOrder(id)).toBe('not_due');
    expect(await reserved(ctx)).toBe(2);
  });

  it('moves many at once', async () => {
    const ctx = await setup();
    const ids = [await place(ctx), await place(ctx)];
    await move(ctx, ids[0], 'delivered');
    const res = await ctx.api('post', '/orders/bulk').send({ action: 'set_status', orderIds: ids, payload: { status: 'cancelled' } });
    expect(res.body).toMatchObject({ succeeded: 2, failed: 0 });
    expect(await reserved(ctx)).toBe(0);
  });
});

describe('where the stage table still stands', () => {
  it('an order booked with a connected courier', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await move(ctx, id, 'ready_to_ship');
    await db.sequelize.transaction((transaction) =>
      insertShipment({ workspaceId: ctx.ws, orderId: id, carrierCode: 'bosta', waybillNumber: 'BST1', carrierResponse: { carrierShipmentId: 'x1' }, status: 'in_transit' }, transaction)
    );
    const order = (await ctx.api('get', `/orders/${id}`)).body.order;
    expect(order.nextStages).toEqual(['out_for_delivery', 'delivered', 'delivery_failed', 'returned']);
    const res = await move(ctx, id, 'cancelled');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATUS_TRANSITION');
  });

  it('an order whose return was put back in stock', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await move(ctx, id, 'delivered');
    await db.ReturnRequest.create({ workspaceId: ctx.ws, orderId: id, reason: 'other', status: 'refunded', restockedAt: new Date() });
    expect((await ctx.api('get', `/orders/${id}`)).body.order.nextStages).toEqual(['returned']);
    expect((await move(ctx, id, 'cancelled')).status).toBe(409);
  });

  it('a sale of the till, whose units left the shelf as it was rung up', async () => {
    const ctx = await setup();
    const id = await place(ctx);
    await move(ctx, id, 'delivered');
    await db.Order.update({ source: 'pos' }, { where: { id } });
    expect((await ctx.api('get', `/orders/${id}`)).body.order.nextStages).toEqual(['returned']);
    expect((await move(ctx, id, 'cancelled')).status).toBe(409);
  });

  it('every order while the feature is off', async () => {
    env.storeFeatures.splice(env.storeFeatures.indexOf(FEATURE), 1);
    try {
      const ctx = await setup();
      const id = await place(ctx);
      expect((await ctx.api('get', `/orders/${id}`)).body.order.nextStages).toEqual(['ready_to_ship', 'needs_follow_up', 'cancelled']);
      expect((await move(ctx, id, 'delivered')).status).toBe(409);
    } finally {
      env.storeFeatures.push(FEATURE);
    }
  });
});
