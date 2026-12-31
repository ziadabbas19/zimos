'use strict';

// The cart and the product page within the stock (inventory/sellable.js): a
// quantity the order would be refused for is refused as it is added, counted
// in pieces over the whole cart; the page offers no quantity it can't fill.

const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');

afterEach(() => {
  env.storeFeatures.length = 0;
  env.combos.enabled = false;
});

async function store(stock) {
  const ctx = await setupWorkspaceWithProduct({ price: 1000, stock });
  ctx.H = { Authorization: `Bearer ${ctx.auth.accessToken}` };
  ctx.token = (await request(app).post(`/api/v1/store/${ctx.workspace.id}/cart`)).body.guestToken;
  ctx.add = (body) => request(app).post(`/api/v1/store/${ctx.workspace.id}/cart/items`).set('X-Cart-Token', ctx.token).send({ variantId: ctx.variant.id, quantity: 1, ...body });
  ctx.change = (id, quantity) => request(app).patch(`/api/v1/store/${ctx.workspace.id}/cart/items/${id}`).set('X-Cart-Token', ctx.token).send({ quantity });
  ctx.page = async () => (await request(app).get(`/api/v1/store/${ctx.workspace.id}/products/${ctx.product.id}?t=${Math.random()}`)).body.product;
  return ctx;
}

const refused = (res) => {
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
  // The storefront never says how many are left.
  expect(res.body.error.message).not.toMatch(/\d/);
};

const offerOf = async (ctx, quantity) => {
  const offer = await db.Offer.create({ workspaceId: ctx.workspace.id, productId: ctx.product.id, name: `Pack of ${quantity}`, pricingMode: 'fixed', priceAmount: 900 * quantity, currency: ctx.variant.currency, status: 'active' });
  await db.OfferVariant.create({ offerId: offer.id, variantId: ctx.variant.id, quantity });
  return offer;
};

describe('the cart', () => {
  it('refuses more than the stock as it is added or raised, and leaves the cart as it was', async () => {
    const ctx = await store(2);
    refused(await ctx.add({ quantity: 3 }));
    const added = await ctx.add({ quantity: 2 });
    expect(added.status).toBe(201);
    refused(await ctx.add({ quantity: 1 }));
    const [line] = added.body.items;
    refused(await ctx.change(line.id, 3));
    expect((await db.CartItem.findByPk(line.id)).quantity).toBe(2);
  });

  it('keeps every piece of taps that land together, on one line', async () => {
    const ctx = await store(50);
    const all = await Promise.all([1, 2, 3, 4].map(() => ctx.add({ quantity: 1 })));
    expect(all.map((res) => res.status)).toEqual([201, 201, 201, 201]);
    const cart = await db.Cart.findOne({ where: { workspaceId: ctx.workspace.id } });
    expect((await db.CartItem.findAll({ where: { cartId: cart.id } })).map((line) => line.quantity)).toEqual([4]);
  });

  it('hears the count at checkout only from its own staff', async () => {
    const ctx = await store(2);
    const order = { contact: { fullName: 'Curious Visitor', phone: '01077001100' }, shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 St' }, paymentMethod: 'cod' };
    const send = (path, body, headers = {}) =>
      request(app).post(path).set({ 'Idempotency-Key': `cs-${Date.now()}-${Math.random()}`, ...headers }).send({ ...order, ...body });

    refused(await send(`/api/v1/store/${ctx.workspace.id}/checkout`, { item: { variantId: ctx.variant.id, quantity: 1000 } }));
    await ctx.add({ quantity: 2 });
    await db.ProductVariant.update({ stockOnHand: 1 }, { where: { id: ctx.variant.id } });
    refused(await send(`/api/v1/store/${ctx.workspace.id}/checkout`, {}, { 'X-Cart-Token': ctx.token }));

    const staff = await send(`/api/v1/workspaces/${ctx.workspace.id}/orders`, { items: [{ variantId: ctx.variant.id, quantity: 7 }] }, ctx.H);
    expect(staff.body.error).toMatchObject({ code: 'INSUFFICIENT_STOCK', message: expect.stringContaining('requested 7, available 1') });
  });

  it('counts the pieces of an offer with the plain line of the same variant', async () => {
    const ctx = await store(4);
    const pack = await offerOf(ctx, 3);
    expect((await ctx.add({ offerId: pack.id })).status).toBe(201);
    expect((await ctx.add({ quantity: 1 })).status).toBe(201);
    refused(await ctx.add({ quantity: 1 }));
    refused(await ctx.add({ offerId: pack.id }));
  });

  it('lowers a line whose stock ran down since', async () => {
    const ctx = await store(5);
    const [line] = (await ctx.add({ quantity: 5 })).body.items;
    await db.ProductVariant.update({ stockOnHand: 1 }, { where: { id: ctx.variant.id } });
    expect((await ctx.change(line.id, 3)).status).toBe(200);
    refused(await ctx.change(line.id, 4));
  });

  it('holds back neither a variant that oversells nor a pre-order within its limit', async () => {
    const ctx = await store(1);
    await db.ProductVariant.update({ allowOverselling: true }, { where: { id: ctx.variant.id } });
    expect((await ctx.add({ quantity: 9 })).status).toBe(201);

    const pre = await store(1);
    env.storeFeatures.push('preorders');
    await db.Product.update({ preorder: { enabled: true, shipsAt: null, limit: 2, message: null } }, { where: { id: pre.product.id } });
    expect((await pre.add({ quantity: 3 })).status).toBe(201);
    refused(await pre.add({ quantity: 1 }));
  });

  it('counts the products of a combo', async () => {
    env.combos.enabled = true;
    const ctx = await store(2);
    const other = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { price: 2000, stock: 10 });
    const made = await request(app).post(`/api/v1/workspaces/${ctx.workspace.id}/combos`).set(ctx.H).send({
      name: 'Set',
      status: 'active',
      items: [
        { productId: ctx.product.id, variantId: ctx.variant.id, quantity: 1 },
        { productId: other.product.id, variantId: other.variant.id, quantity: 1 },
      ],
      pricingMode: 'fixed_price',
      priceValue: 2500,
    });
    const set = { variantId: undefined, comboId: made.body.combo.id };
    expect((await ctx.add({ quantity: 1 })).status).toBe(201);
    expect((await ctx.add({ ...set, quantity: 1 })).status).toBe(201);
    refused(await ctx.add({ ...set, quantity: 1 }));
    refused(await ctx.add({ quantity: 1 }));
  });
});

describe('the quote the order form asks', () => {
  const quote = async (ctx, items) => (await request(app).post(`/api/v1/store/${ctx.workspace.id}/shipping-quote`).send({ country: 'EG', items }).expect(200)).body.quote;

  it('names what it asks too many of, and still prices it', async () => {
    const ctx = await store(4);
    const pack = await offerOf(ctx, 3);
    expect((await quote(ctx, [{ variantId: ctx.variant.id, quantity: 4 }])).shortVariantIds).toEqual([]);
    const over = await quote(ctx, [{ variantId: ctx.variant.id, quantity: 5 }]);
    expect(over.shortVariantIds).toEqual([ctx.variant.id]);
    expect(over.subtotal).toBe(5000);
    // Pieces of every line of the variant count together, as the order reserves them.
    expect((await quote(ctx, [{ variantId: ctx.variant.id, offerId: pack.id, quantity: 1 }, { variantId: ctx.variant.id, quantity: 2 }])).shortVariantIds).toEqual([ctx.variant.id]);
  });

  it('has nothing to say about a variant that oversells', async () => {
    const ctx = await store(1);
    await db.ProductVariant.update({ allowOverselling: true }, { where: { id: ctx.variant.id } });
    expect((await quote(ctx, [{ variantId: ctx.variant.id, quantity: 9 }])).shortVariantIds).toEqual([]);
  });
});

describe('the product page', () => {
  it('offers only the quantities the stock can fill, and all of them again with stock', async () => {
    const ctx = await store(2);
    const bundle = await request(app).post(`/api/v1/workspaces/${ctx.workspace.id}/bundles`).set(ctx.H).send({
      name: 'More for less',
      tiers: [
        { quantity: 1, discountType: 'percentage', discountValue: 0 },
        { quantity: 2, discountType: 'percentage', discountValue: 1000 },
        { quantity: 3, discountType: 'percentage', discountValue: 2000 },
      ],
    });
    expect(bundle.status).toBe(201);
    await request(app).put(`/api/v1/workspaces/${ctx.workspace.id}/bundles/${bundle.body.bundle.id}/products`).set(ctx.H).send({ productIds: [ctx.product.id] }).expect(200);
    await offerOf(ctx, 2);
    await offerOf(ctx, 3);
    const names = (page) => page.offers.map((o) => o.name).filter((n) => /^Pack/.test(n)).sort();

    let page = await ctx.page();
    expect(page.bundle.tiers.map((t) => t.quantity)).toEqual([1, 2]);
    expect(names(page)).toEqual(['Pack of 2']);

    await db.ProductVariant.update({ stockOnHand: 3 }, { where: { id: ctx.variant.id } });
    page = await ctx.page();
    expect(page.bundle.tiers.map((t) => t.quantity)).toEqual([1, 2, 3]);
    expect(names(page)).toEqual(['Pack of 2', 'Pack of 3']);
  });
});
