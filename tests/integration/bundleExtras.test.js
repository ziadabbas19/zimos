'use strict';

// "2 for 180" is the price of two pieces: the engraving and the menu choices
// the shopper paid for on them come on top, in the quote, the cart, the order
// and an edit of it.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');

const PRICE = 10000;
const ENGRAVING = 5000;
const CHEESE = 1500;

async function storeWithTier(tier) {
  const ctx = await setupWorkspaceWithProduct({ price: PRICE, stock: 50 });
  const H = { Authorization: `Bearer ${ctx.auth.accessToken}` };
  const base = `/api/v1/workspaces/${ctx.workspace.id}`;
  const store = `/api/v1/store/${ctx.workspace.id}`;
  await db.Product.update({ customFields: [{ id: 'engraving', type: 'text', label: 'Engraving', required: false, priceDeltaAmount: ENGRAVING }] }, { where: { id: ctx.product.id } });
  const group = await db.ProductOptionGroup.create({ workspaceId: ctx.workspace.id, productId: ctx.product.id, name: 'Extras', maxSelect: 1, active: true });
  const cheese = await db.ProductOptionChoice.create({ workspaceId: ctx.workspace.id, groupId: group.id, name: 'Cheese', priceDeltaAmount: CHEESE, active: true });
  const bundle = await request(app)
    .post(`${base}/bundles`)
    .set(H)
    .send({ name: 'Pair', tiers: [{ quantity: 1, discountType: 'percentage', discountValue: 0 }, { quantity: 2, ...tier }] })
    .expect(201);
  await request(app).put(`${base}/bundles/${bundle.body.bundle.id}/products`).set(H).send({ productIds: [ctx.product.id] }).expect(200);
  return { ...ctx, H, base, store, options: [{ groupId: group.id, choiceIds: [cheese.id] }] };
}

/** What the quote, the coupon preview, the cart and the order say these lines cost. */
async function everywhere(ctx, lines) {
  const quote = await request(app).post(`${ctx.store}/shipping-quote`).send({ items: lines }).expect(200);
  // What a code is weighed against, before the order.
  const preview = await request(app).post(`${ctx.store}/coupon-preview`).send({ code: 'NONE', items: lines }).expect(200);
  expect(preview.body.coupon.subtotal).toBe(quote.body.quote.subtotal);
  const token = (await request(app).post(`${ctx.store}/cart`).send({})).body.guestToken;
  let cart;
  for (const line of lines) cart = await request(app).post(`${ctx.store}/cart/items`).set('X-Cart-Token', token).send(line).expect(201);
  const order = await request(app)
    .post(`${ctx.store}/checkout`)
    .set('X-Cart-Token', token)
    .set('Idempotency-Key', `bx-${token}`)
    .send({ contact: { fullName: 'Pair Buyer', phone: '01066668888' }, shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 Pair St' }, paymentMethod: 'cod' })
    .expect(201);
  return { quote: quote.body.quote.subtotal, cart: cart.body.subtotal, order: Number(order.body.order.subtotalAmount), id: order.body.order.id };
}

const FIXED = { discountType: 'fixed_price', discountValue: 18000 };

describe('a bundle on a product with priced extras', () => {
  it('a fixed price covers the pieces, not the extras on them', async () => {
    const ctx = await storeWithTier(FIXED);
    const line = (quantity, more) => ({ variantId: ctx.variant.id, quantity, ...more });
    const engraved = { customizations: { engraving: 'Nour' } };

    const both = await everywhere(ctx, [line(2, engraved)]);
    expect(both).toMatchObject({ quote: 28000, cart: 28000, order: 28000 });
    const mixed = await everywhere(ctx, [line(1, engraved), line(1, { options: ctx.options })]);
    expect(mixed).toMatchObject({ quote: 24500, cart: 24500, order: 24500 });
    const plain = await everywhere(ctx, [line(2)]);
    expect(plain).toMatchObject({ quote: 18000, cart: 18000, order: 18000 });

    // Edited to four pieces: two pairs, with the engraving on each piece still charged.
    await request(app).put(`${ctx.base}/orders/${both.id}/items`).set(ctx.H).send({ items: [line(4)] }).expect(200);
    expect(Number((await db.Order.findByPk(both.id)).subtotalAmount)).toBe(2 * 18000 + 4 * ENGRAVING);
  });

  it('a percentage still comes off all of it', async () => {
    const ctx = await storeWithTier({ discountType: 'percentage', discountValue: 1000 });
    const got = await everywhere(ctx, [{ variantId: ctx.variant.id, quantity: 2, customizations: { engraving: 'Nour' } }]);
    expect(got).toMatchObject({ quote: 27000, cart: 27000, order: 27000 });
  });
});
