'use strict';

// The thank-you page's offer (offers/offerRules.js): after an order paid
// online it is a second order linked to the first (offers/upsellFollowOn.js),
// with no second shipping fee; on a cash-on-delivery order it is one more line.

const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');
const { suggestCrossSell } = require('../../src/modules/offers/offerRules');

/** A store that charges 5000 for delivery: main product 20000, thank-you offer 7000. */
async function setup() {
  const ctx = await setupWorkspaceWithProduct({ price: 20000, stock: 20 });
  const ws = ctx.workspace.id;
  const api = (method, path) =>
    request(app)[method](`/api/v1/workspaces/${ws}${path}`).set({ Authorization: `Bearer ${ctx.auth.accessToken}` });
  expect((await api('patch', '').send({ settings: { default_shipping_rate_amount: 5000 } })).status).toBe(200);
  const addOn = await createProductWithVariant(ctx.auth.accessToken, ws, { price: 10000, stock: 10 });
  const offer = await api('post', `/catalog/products/${addOn.product.id}/offers`).send({
    name: 'Thank-you deal',
    priceAmount: 7000,
    lines: [{ variantId: addOn.variant.id, quantity: 1 }],
  });
  expect(offer.status).toBe(201);
  expect((await api('post', '/offers/upsells').send({ offerId: offer.body.offer.id })).status).toBe(201);
  return { ...ctx, ws, api, offerId: offer.body.offer.id };
}

async function checkout(ctx) {
  const res = await request(app)
    .post(`/api/v1/store/${ctx.ws}/checkout`)
    .set('Idempotency-Key', `thanks-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({
      item: { variantId: ctx.variant.id, quantity: 1 },
      contact: { fullName: 'Thankful Buyer', phone: '01023456789' },
      shippingAddress: { country: 'EG', province: 'Cairo', city: 'Nasr City', addressLine: '12 Abbas El Akkad Street' },
      paymentMethod: 'cod',
    });
  expect(res.status).toBe(201);
  expect(Number(res.body.order.shippingAmount)).toBe(5000);
  return res.body.order;
}

const upsell = (ctx, order) => `/api/v1/store/${ctx.ws}/orders/${order.id}/upsell`;
const accept = (ctx, order) => request(app).post(upsell(ctx, order)).send({ number: order.orderNumber, offerId: ctx.offerId });

describe('products bought together', () => {
  it('are read from real orders, never from test ones', async () => {
    const ctx = await setup();
    const other = await createProductWithVariant(ctx.auth.accessToken, ctx.ws, { price: 5000, stock: 10 });
    const res = await ctx
      .api('post', '/orders')
      .set('Idempotency-Key', `together-${Date.now()}`)
      .send({
        items: [{ variantId: ctx.variant.id, quantity: 1 }, { variantId: other.variant.id, quantity: 1 }],
        contact: { fullName: 'Pair Buyer', phone: '01023456780' },
        shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 Pair St' },
        paymentMethod: 'cod',
      });
    expect(res.status).toBe(201);
    const suggested = async () => (await suggestCrossSell(ctx.ws, [ctx.product.id], 'cart')).products.map((p) => p.id);
    expect(await suggested()).toEqual([other.product.id]);
    await db.Order.update({ isTest: true }, { where: { id: res.body.order.id } });
    expect(await suggested()).toEqual([]);
  });
});

describe('the thank-you offer', () => {
  it('after an order paid online is a linked order, with no second shipping fee', async () => {
    const ctx = await setup();
    const order = await checkout(ctx);
    // As a gateway's webhook leaves it.
    await db.Order.update({ paymentMethod: 'card', financialState: 'paid', amountPaid: order.totalAmount }, { where: { id: order.id } });

    const shown = await request(app).get(upsell(ctx, order)).query({ number: order.orderNumber });
    expect(shown.body.upsell).toMatchObject({ offerId: ctx.offerId, followOn: true });

    const res = await accept(ctx, order);
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ followOn: true, subtotalAmount: 7000, shippingAmount: 0, totalAmount: 7000 });

    const followOn = await db.Order.findByPk(res.body.order.id);
    expect(followOn.linkedFromOrderId).toBe(order.id);
    expect(Number(followOn.shippingAmount)).toBe(0);
    // The paid order keeps the shipping it was paid with.
    expect(Number((await db.Order.findByPk(order.id)).shippingAmount)).toBe(5000);
    expect((await accept(ctx, order)).body.error.code).toBe('UPSELL_CLOSED');
  });

  it('on a cash-on-delivery order is one more line, with shipping charged once', async () => {
    const ctx = await setup();
    const order = await checkout(ctx);
    const res = await accept(ctx, order);
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ id: order.id, subtotalAmount: 27000, shippingAmount: 5000 });
  });
});
