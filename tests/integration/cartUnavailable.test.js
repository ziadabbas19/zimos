'use strict';

// A cart line whose product, offer or menu choice was taken off sale: marked in
// the cart, counted for nothing, and named when the checkout refuses the cart.

const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');

async function store() {
  const { auth, workspace, product, variant } = await setupWorkspaceWithProduct({ price: 10000, stock: 50 });
  const b = await createProductWithVariant(auth.accessToken, workspace.id, { price: 5000, stock: 50 });
  const api = (method, path) => request(app)[method](`/api/v1/workspaces/${workspace.id}${path}`).set('Authorization', `Bearer ${auth.accessToken}`);
  const base = `/api/v1/store/${workspace.id}`;
  const token = (await request(app).post(`${base}/cart`)).body.guestToken;
  const cart = async () => (await request(app).get(`${base}/cart`).set('X-Cart-Token', token)).body;
  const add = (body) => request(app).post(`${base}/cart/items`).set('X-Cart-Token', token).send({ quantity: 1, ...body }).expect(201);
  const checkout = () =>
    request(app)
      .post(`${base}/checkout`)
      .set({ 'Idempotency-Key': `cu-${Date.now()}-${Math.random()}`, 'X-Cart-Token': token })
      .send({ contact: { fullName: 'Returning Shopper', phone: '01077002200' }, shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 St' }, paymentMethod: 'cod' });
  return { ws: workspace.id, a: { product, variant }, b, api, base, token, cart, add, checkout };
}

/** The cart with its first line gone and its second still for sale, then the checkout that names it. */
async function expectFirstGone(ctx) {
  const cart = await ctx.cart();
  expect(cart.items.map((i) => Boolean(i.unavailable))).toEqual([true, false]);
  expect([cart.items[0].lineTotal, cart.subtotal]).toEqual([0, 5000]);
  const [gone] = cart.items;
  const res = await ctx.checkout();
  expect([res.status, res.body.error.code]).toEqual([422, 'CART_ITEM_UNAVAILABLE']);
  expect(res.body.error.details).toEqual([{ itemId: gone.id, variantId: gone.variantId }]);
  // Without it the cart is an order.
  await request(app).delete(`${ctx.base}/cart/items/${gone.id}`).set('X-Cart-Token', ctx.token).expect(200);
  expect((await ctx.checkout()).status).toBe(201);
}

describe('a cart line that can no longer be bought', () => {
  it('its product archived', async () => {
    const ctx = await store();
    await ctx.add({ variantId: ctx.a.variant.id });
    await ctx.add({ variantId: ctx.b.variant.id });
    expect((await ctx.cart()).items.some((i) => i.unavailable)).toBe(false);
    await db.Product.update({ status: 'archived' }, { where: { id: ctx.a.product.id } });
    await expectFirstGone(ctx);
  });

  it('its offer archived', async () => {
    const ctx = await store();
    const { offer } = (await ctx.api('post', `/catalog/products/${ctx.a.product.id}/offers`).send({ name: 'Two', priceAmount: 15000, lines: [{ variantId: ctx.a.variant.id, quantity: 2 }] }).expect(201)).body;
    await ctx.add({ variantId: ctx.a.variant.id, offerId: offer.id });
    await ctx.add({ variantId: ctx.b.variant.id });
    await ctx.api('patch', `/catalog/offers/${offer.id}`).send({ status: 'archived' }).expect(200);
    await expectFirstGone(ctx);
  });

  it('its menu choice switched off, or a choice it never made now asked for', async () => {
    const ctx = await store();
    const menu = (choices, required = false) => ctx.api('put', `/product-options/${ctx.a.product.id}`).send({ groups: [{ name: 'Size', required, choices }] }).expect(200);
    const [group] = (await menu([{ name: 'S' }, { name: 'L', priceDeltaAmount: 500 }])).body.groups;
    await ctx.add({ variantId: ctx.a.variant.id, options: [{ groupId: group.id, choiceIds: [group.choices[1].id] }] });
    await ctx.add({ variantId: ctx.a.variant.id });
    await ctx.api('put', `/product-options/${ctx.a.product.id}`).send({ groups: [{ id: group.id, name: 'Size', choices: [{ id: group.choices[0].id, name: 'S' }, { id: group.choices[1].id, name: 'L', active: false }] }] }).expect(200);
    expect((await ctx.cart()).items.map((i) => Boolean(i.unavailable))).toEqual([true, false]);

    await menu([{ name: 'S' }], true);
    expect((await ctx.cart()).items.map((i) => Boolean(i.unavailable))).toEqual([true, true]);
    expect((await ctx.checkout()).body.error).toMatchObject({ code: 'CART_ITEM_UNAVAILABLE', details: [{}, {}] });
  });
});
