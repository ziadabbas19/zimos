'use strict';

// The quote's `tax` is the tax the order then charges, to the unit: each case
// quotes a basket and places it.

const crypto = require('crypto');
const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');

const PROVINCE = 'القاهرة (Cairo)';
const contact = { fullName: 'Tax Shopper', phone: '01012345678' };
const address = { country: 'EG', province: PROVINCE, city: 'Cairo', addressLine: '5 Tax Street' };
const FEE = 5555;

const REWARDS = env.cartRewards.enabled;
afterEach(() => {
  env.cartRewards.enabled = REWARDS;
});

/** Two products (199.99 and 333.33) and a delivery fee; `rates` as TaxRate rows, `product: 1|2` for one product's own. */
async function store({ rates = [], settings = {} } = {}) {
  const ctx = await setupWorkspaceWithProduct({ price: 19999, stock: 100 });
  const ws = ctx.workspace.id;
  const second = await createProductWithVariant(ctx.auth.accessToken, ws, { price: 33333, stock: 100 });
  const row = await db.Workspace.findByPk(ws);
  await row.update({ settings: { ...(row.settings || {}), tax_enabled: true, default_shipping_rate_amount: FEE, ...settings } });
  const productIds = { 1: ctx.product.id, 2: second.product.id };
  for (const { product, ...rate } of rates) {
    await db.TaxRate.create({ workspaceId: ws, name: 'Tax', country: 'EG', rateBasisPoints: 1400, ...rate, productId: product ? productIds[product] : null });
  }
  const lines = [
    { variantId: ctx.variant.id, quantity: 3 },
    { variantId: second.variant.id, quantity: 1 },
  ];
  return { ws, lines, productIds, H: { Authorization: `Bearer ${ctx.auth.accessToken}` } };
}

/** Quotes the basket and orders it, with the checkout's choices (`extra`) on both. */
async function quoteAndOrder({ ws, lines }, { deliveryMethod, ...extra } = {}) {
  const choices = { ...extra, ...(deliveryMethod ? { deliveryMethod } : {}) };
  const quoted = await request(app).post(`/api/v1/store/${ws}/shipping-quote`).send({ country: 'EG', governorate: PROVINCE, items: lines, ...choices });
  expect(quoted.status).toBe(200);
  const placed = await request(app)
    .post(`/api/v1/store/${ws}/checkout`)
    .set('Idempotency-Key', `tax-${crypto.randomUUID()}`)
    .send({ item: lines[0], extraItems: lines.slice(1), contact, ...(deliveryMethod ? {} : { shippingAddress: address }), paymentMethod: 'cod', ...choices });
  expect(placed.status).toBe(201);
  const { quote } = quoted.body;
  const { order } = placed.body;
  expect(quote.tax.amount).toBe(Number(order.taxAmount));
  expect(Number(order.totalAmount)).toBe(quote.subtotal - Number(order.discountAmount) + Number(order.shippingAmount) + quote.tax.amount);
  return { quote, order };
}

const TAXED = [{ appliesToShipping: true }];

describe('the tax in the shipping quote is the one the order charges', () => {
  it('on top of the prices, with and without tax on the delivery', async () => {
    const plain = await quoteAndOrder(await store({ rates: [{ appliesToShipping: false }] }));
    // 14% of each line: 599.97 and 333.33.
    expect(plain.quote.tax).toEqual({ amount: 8400 + 4667, inclusive: false });
    expect(plain.order.paymentMethod).toBe('cod');
    const shipped = await quoteAndOrder(await store({ rates: TAXED }));
    expect(shipped.quote.tax.amount).toBe(8400 + 4667 + 778);
  });

  it('nothing when the prices hold it, when the store does not charge tax or has no rate for the address', async () => {
    expect((await quoteAndOrder(await store({ rates: [{ pricesIncludeTax: true, appliesToShipping: true }] }))).quote.tax).toEqual({ amount: 0, inclusive: true });
    expect((await quoteAndOrder(await store({ rates: TAXED, settings: { tax_enabled: false } }))).quote.tax).toEqual({ amount: 0, inclusive: false });
    expect((await quoteAndOrder(await store({ rates: [{ country: 'SA' }] }))).quote.tax).toEqual({ amount: 0, inclusive: false });
  });

  it('with rates of their own for some products, one of them inclusive', async () => {
    const own = await quoteAndOrder(await store({ rates: [...TAXED, { product: 1, rateBasisPoints: 500 }] }));
    expect(own.quote.tax.amount).toBe(3000 + 4667 + 778);
    const mixed = await quoteAndOrder(await store({ rates: [...TAXED, { product: 2, rateBasisPoints: 500, pricesIncludeTax: true }] }));
    expect(mixed.quote.tax).toEqual({ amount: 8400 + 778, inclusive: true });
  });

  it('after a percentage code, one for a single product, one that covers the delivery, and a free-shipping one', async () => {
    const ctx = await store({ rates: [...TAXED, { product: 1, rateBasisPoints: 500 }] });
    const code = (fields) => db.Discount.create({ workspaceId: ctx.ws, status: 'active', type: 'percentage', value: 1250, ...fields });
    await code({ code: 'PCT' });
    await code({ code: 'ONE', productRestrictions: [ctx.productIds[2]] });
    await code({ code: 'FEE', appliesToShipping: true });
    await code({ code: 'SHIP', type: 'free_shipping', value: 0 });
    const full = 3000 + 4667 + 778;
    const amounts = {};
    for (const discountCode of ['PCT', 'ONE', 'FEE', 'SHIP']) amounts[discountCode] = (await quoteAndOrder(ctx, { discountCode })).quote.tax.amount;
    expect(amounts.PCT).toBeLessThan(full);
    expect(amounts.ONE).toBeLessThan(full);
    expect(amounts.SHIP).toBe(full - 778);
    // A code that no longer works takes nothing off, and does not stop the quote.
    const wrong = await request(app).post(`/api/v1/store/${ctx.ws}/shipping-quote`).send({ governorate: PROVINCE, items: ctx.lines, discountCode: 'NOPE' });
    expect(wrong.body.quote.tax.amount).toBe(full);
  });

  it('after an automatic discount', async () => {
    const ctx = await store({ rates: TAXED });
    await db.Discount.create({ workspaceId: ctx.ws, status: 'active', code: null, type: 'percentage', value: 1000 });
    const { quote } = await quoteAndOrder(ctx);
    expect(quote.automaticDiscount.amount).toBe(9333);
    expect(quote.tax.amount).toBeLessThan(8400 + 4667 + 778);
  });

  it('with the delivery the shopper chose: an option, an area, the store', async () => {
    const options = { standard: {}, extra: [{ key: 'fast', nameAr: 'سريع', nameEn: 'Fast', mode: 'add', amount: 4000, active: true }] };
    const ctx = await store({ rates: TAXED, settings: { shipping_options: options } });
    expect((await quoteAndOrder(ctx, { shippingOption: 'fast' })).quote.tax.amount).toBe(8400 + 4667 + 1338);

    const zones = await store({ rates: TAXED, settings: { delivery_zones_enabled: true } });
    const zone = await db.DeliveryZone.create({ workspaceId: zones.ws, name: 'Near', feeAmount: 1000, active: true, sortOrder: 0 });
    expect((await quoteAndOrder(zones, { deliveryZoneId: zone.id })).quote.tax.amount).toBe(8400 + 4667 + 140);

    const pickup = await store({ rates: [{ country: null, appliesToShipping: true }], settings: { store_pickup: { enabled: true, address: '1 Shop St' } } });
    expect((await quoteAndOrder(pickup, { deliveryMethod: 'pickup' })).quote.tax.amount).toBe(8400 + 4667);
  });

  it('after a cart reward, alone and with a code beside it', async () => {
    env.cartRewards.enabled = true;
    const ctx = await store({ rates: TAXED });
    const save = (allowCouponStacking) =>
      request(app)
        .put(`/api/v1/workspaces/${ctx.ws}/cart-rewards`)
        .set(ctx.H)
        .send({ enabled: true, allowCouponStacking, tiers: [{ thresholdAmount: 50000, type: 'percent', value: 10 }], trustItems: [] })
        .expect(200);
    await db.Discount.create({ workspaceId: ctx.ws, status: 'active', code: 'FIVE', type: 'percentage', value: 500 });
    await save(false);
    const alone = await quoteAndOrder(ctx, { discountCode: 'FIVE' });
    await save(true);
    const both = await quoteAndOrder(ctx, { discountCode: 'FIVE' });
    expect(both.quote.tax.amount).toBeLessThan(alone.quote.tax.amount);
  });

  it('is on the order the shopper follows', async () => {
    const ctx = await store({ rates: TAXED });
    const { order } = await quoteAndOrder(ctx);
    const res = await request(app).get(`/api/v1/store/${ctx.ws}/orders/track`).query({ phone: contact.phone, number: order.orderNumber });
    expect(res.body.result).toMatchObject({ taxAmount: String(order.taxAmount), paymentMethod: 'cod' });
  });
});
