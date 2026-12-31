'use strict';

// The till (modules/pos): a sale rung up at a stock location is an order that
// is paid and handed over at once, its units taken from that location and the
// store total together; its reports and board card.

const crypto = require('crypto');
const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct, createProductWithVariant, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');
const inventoryService = require('../../src/modules/inventory/inventoryService');

const FEATURES = ['pos', 'stock_locations', 'analytics_board'];
const ORIGINAL_FEATURES = [...env.storeFeatures];
beforeAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES, ...FEATURES);
});
afterAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
});

let ctx;
const api = (method, path, token = ctx.auth.accessToken) =>
  request(app)[method](`/api/v1/workspaces/${ctx.workspace.id}${path}`).set({ Authorization: `Bearer ${token}` });
const ring = (body, token) => api('post', '/pos/sales', token).set('Idempotency-Key', crypto.randomUUID()).send(body);
const variantNow = (id = ctx.variant.id) => db.ProductVariant.findByPk(id);
const locations = async () => (await api('get', '/pos/locations')).body.locations;
const main = async () => (await locations()).find((l) => l.isDefault);
const addLocation = async (name) => (await api('post', '/stock-locations').send({ name })).body.location;
const place = (location, quantity, variant = ctx.variant) => api('put', `/stock-locations/${location.id}/stock/${variant.id}`).send({ quantity });

beforeEach(async () => {
  ctx = await setupWorkspaceWithProduct({ workspaceName: 'Corner Shop', stock: 10, price: 5000 });
});

describe('the till', () => {
  it('answers 404 while the switch is off', async () => {
    env.storeFeatures.splice(env.storeFeatures.indexOf('pos'), 1);
    try {
      expect((await api('get', '/pos/locations')).status).toBe(404);
      expect((await ring({ locationId: ctx.workspace.id, items: [], paymentMethod: 'cash' })).status).toBe(404);
    } finally {
      env.storeFeatures.push('pos');
    }
  });

  it('lists the open locations and the stock the till may sell at each', async () => {
    const shop = await addLocation('Mall kiosk');
    await place(shop, 3);
    expect((await locations()).map((l) => [l.name, l.isDefault])).toEqual([
      [(await main()).name, true],
      ['Mall kiosk', false],
    ]);
    const at = async (location) => (await api('get', '/pos/products').query({ locationId: location.id, q: ctx.variant.sku })).body.products[0].variants[0];
    expect(await at(shop)).toMatchObject({ variantId: ctx.variant.id, priceAmount: 5000, available: 3 });
    expect((await at(await main())).available).toBe(7);
  });

  it('shows a branch no more than the store has free, orders being held on the whole', async () => {
    const shop = await addLocation('Mall kiosk');
    await place(shop, 8);
    await variantNow().then((v) => v.update({ reservedStock: 5 }));
    const res = await api('get', '/pos/products').query({ locationId: shop.id, q: ctx.variant.sku });
    expect(res.body.products[0].variants[0].available).toBe(5);
  });

  it('reads the stock of every product shown in one query, not one each', async () => {
    for (let i = 0; i < 2; i += 1) await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { stock: 5 });
    const home = await main();
    const query = jest.spyOn(db.sequelize, 'query');
    try {
      const { products } = (await api('get', '/pos/products').query({ locationId: home.id })).body;
      expect(products.map((p) => p.variants[0].available).sort()).toEqual([10, 5, 5]);
      expect(query.mock.calls.filter(([sql]) => String(sql.query || sql).includes('stock_transfer_items'))).toHaveLength(1);
    } finally {
      query.mockRestore();
    }
  });

  it('rings up a cash sale at a location: paid, handed over, stock off the location and the total, change given', async () => {
    const shop = await addLocation('Downtown shop');
    await place(shop, 4);

    const res = await ring({ locationId: shop.id, items: [{ variantId: ctx.variant.id, quantity: 3 }], paymentMethod: 'cash', cashReceivedAmount: 20000 });
    expect(res.status).toBe(201);
    const { sale } = res.body;
    expect(sale).toMatchObject({
      totalAmount: 15000,
      paymentMethod: 'cash',
      cashReceivedAmount: 20000,
      changeAmount: 5000,
      location: { id: shop.id, name: 'Downtown shop' },
      items: [{ variantId: ctx.variant.id, quantity: 3, unitPriceAmount: 5000, lineTotalAmount: 15000 }],
    });
    expect(sale.cashier.id).toBeTruthy();

    const order = await db.Order.findByPk(sale.orderId);
    expect(order).toMatchObject({ source: 'pos', paymentMethod: 'cash', financialState: 'paid', fulfillmentState: 'fulfilled', posLocationId: shop.id });
    expect(Number(order.amountPaid)).toBe(15000);
    expect(Number(order.shippingAmount)).toBe(0);
    expect(order.completedAt).toBeTruthy();
    expect(await db.ConfirmationTask.count({ where: { orderId: order.id } })).toBe(0);

    // 10 in all, 4 at the shop: 3 sold there. The default still holds its 6.
    const variant = await variantNow();
    expect(variant.stockOnHand).toBe(7);
    expect(variant.reservedStock).toBe(0);
    expect((await db.LocationStock.findOne({ where: { locationId: shop.id, variantId: ctx.variant.id } })).quantity).toBe(1);
    const byLocation = (await api('get', `/stock-locations/products/${ctx.product.id}`)).body.variants[0].quantities;
    expect(byLocation[(await main()).id]).toBe(6);

    // The order's stage reads it as handed over; the receipt reads again.
    expect((await api('get', `/orders/${order.id}`)).body.order.stage).toBe('delivered');
    expect((await api('get', `/pos/sales/${order.id}`)).body.sale).toMatchObject({ orderNumber: sale.orderNumber, changeAmount: 5000 });
  });

  it('a sale whose answer was lost is not rung up twice', async () => {
    const location = await main();
    const body = { locationId: location.id, items: [{ variantId: ctx.variant.id, quantity: 2 }], paymentMethod: 'cash', cashReceivedAmount: 10000 };
    const send = () => api('post', '/pos/sales').set('Idempotency-Key', 'till-1').send(body);
    const first = await send();
    expect(first.status).toBe(201);
    // As the key is left by a till request that failed after the sale was saved.
    const row = { workspaceId: ctx.workspace.id, key: 'till-1' };
    while (!(await db.IdempotencyKey.findOne({ where: { ...row, status: 'completed' } }))) await new Promise((resolve) => setTimeout(resolve, 20));
    await db.IdempotencyKey.update({ status: 'failed', responseStatus: null, responseBody: { orderId: first.body.sale.orderId } }, { where: row });
    const again = await send();
    expect(again.status).toBe(201);
    expect(again.body.sale).toEqual(first.body.sale);
    expect(await db.Order.count({ where: { workspaceId: ctx.workspace.id } })).toBe(1);
    expect((await variantNow()).stockOnHand).toBe(8);
  });

  it('refuses a sale the location cannot cover, and takes nothing', async () => {
    const shop = await addLocation('Stall');
    await place(shop, 2);
    const res = await ring({ locationId: shop.id, items: [{ variantId: ctx.variant.id, quantity: 3 }], paymentMethod: 'card' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'INSUFFICIENT_STOCK_AT_LOCATION', details: [{ variantId: ctx.variant.id, requested: 3, free: 2 }] });
    const variant = await variantNow();
    expect([variant.stockOnHand, variant.reservedStock]).toEqual([10, 0]);
    expect(await db.Order.count({ where: { workspaceId: ctx.workspace.id } })).toBe(0);
  });

  it('sells from the default only what no order holds', async () => {
    const shop = await addLocation('Warehouse');
    await place(shop, 5);
    // The default holds 5; online orders hold 4 of them.
    await inventoryService.reserve({ workspaceId: ctx.workspace.id, variantId: ctx.variant.id, quantity: 4, referenceType: 'test', referenceId: 'held' });
    const home = await main();
    const short = await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 2 }], paymentMethod: 'card' });
    expect(short.status).toBe(409);
    expect(short.body.error.details[0]).toMatchObject({ requested: 2, free: 1 });

    expect((await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 1 }], paymentMethod: 'card' })).status).toBe(201);
    const variant = await variantNow();
    expect([variant.stockOnHand, variant.reservedStock]).toEqual([9, 4]);
  });

  it('refuses cash short of the total, and a card sale needs no cash', async () => {
    const home = await main();
    const short = await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 1 }], paymentMethod: 'cash', cashReceivedAmount: 4000 });
    expect(short.status).toBe(422);
    expect(short.body.error).toMatchObject({ code: 'CASH_SHORT', details: { totalAmount: 5000, cashReceivedAmount: 4000 } });
    expect((await variantNow()).stockOnHand).toBe(10);

    const card = await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 1 }], paymentMethod: 'card' });
    expect(card.status).toBe(201);
    expect(card.body.sale).toMatchObject({ paymentMethod: 'card', cashReceivedAmount: null, changeAmount: null });
  });

  it('prices without saving, with a typed price and discount, and links the customer by phone', async () => {
    const home = await main();
    const body = {
      locationId: home.id,
      items: [{ variantId: ctx.variant.id, quantity: 2, unitPriceAmount: 4500 }],
      discountAmount: 1000,
      customer: { phone: '01012345678', fullName: 'Mona' },
    };
    const preview = await api('post', '/pos/sales/preview').send(body);
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toMatchObject({ subtotalAmount: 9000, discountAmount: 1000, totalAmount: 8000 });
    expect(await db.Order.count({ where: { workspaceId: ctx.workspace.id } })).toBe(0);
    expect((await variantNow()).stockOnHand).toBe(10);

    const sold = await ring({ ...body, paymentMethod: 'cash', cashReceivedAmount: 8000 });
    expect(sold.status).toBe(201);
    expect(sold.body.sale).toMatchObject({ totalAmount: 8000, changeAmount: 0, customer: { name: 'Mona', phone: '01012345678' } });
    const customer = await db.Customer.findOne({ where: { workspaceId: ctx.workspace.id, phoneNormalized: { [db.Sequelize.Op.ne]: 'pos-walk-in' } } });
    expect(customer.fullName).toBe('Mona');
    expect((await db.Order.findByPk(sold.body.sale.orderId)).customerId).toBe(customer.id);
  });

  it('puts a sale without a phone on the store walk-in customer', async () => {
    const home = await main();
    for (let i = 0; i < 2; i++) {
      expect((await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 1 }], paymentMethod: 'card' })).status).toBe(201);
    }
    const walkIns = await db.Customer.findAll({ where: { workspaceId: ctx.workspace.id } });
    expect(walkIns).toHaveLength(1);
    expect(walkIns[0].phoneNormalized).toBe('pos-walk-in');
    expect(walkIns[0].totalOrders).toBe(2);
  });

  it('takes a code of one use each, or of a first order, from every walk-in', async () => {
    const home = await main();
    for (const rule of [{ code: 'ONCE', perCustomerLimit: 1 }, { code: 'FIRST', audience: 'new' }]) {
      await db.Discount.create({ workspaceId: ctx.workspace.id, name: rule.code, type: 'percentage', value: 1000, status: 'active', ...rule });
      for (let i = 0; i < 2; i += 1) {
        const res = await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 1 }], paymentMethod: 'card', discountCode: rule.code });
        expect([rule.code, i, res.status, res.body.error && res.body.error.code]).toEqual([rule.code, i, 201, undefined]);
      }
    }
  });

  it('needs orders.manage, and discounts.manage for a typed price or discount', async () => {
    const home = await main();
    const operator = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'order_operator', 'Cashier');
    const agent = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'confirmation_agent', 'Caller');
    const line = { variantId: ctx.variant.id, quantity: 1 };

    expect((await api('get', '/pos/locations', agent.accessToken)).status).toBe(403);
    expect((await ring({ locationId: home.id, items: [line], paymentMethod: 'card' }, agent.accessToken)).status).toBe(403);
    expect((await ring({ locationId: home.id, items: [{ ...line, unitPriceAmount: 1 }], paymentMethod: 'card' }, operator.accessToken)).status).toBe(403);
    expect((await ring({ locationId: home.id, items: [line], discountAmount: 100, paymentMethod: 'card' }, operator.accessToken)).status).toBe(403);

    const sold = await ring({ locationId: home.id, items: [line], paymentMethod: 'card' }, operator.accessToken);
    expect(sold.status).toBe(201);
    expect(sold.body.sale.cashier.id).toBe(operator.user.id);
  });

  it('is refunded through the order refund, money handed back by the shop', async () => {
    const home = await main();
    const { sale } = (await ring({ locationId: home.id, items: [{ variantId: ctx.variant.id, quantity: 2 }], paymentMethod: 'cash', cashReceivedAmount: 10000 })).body;
    const refund = await api('post', `/orders/${sale.orderId}/refunds`).send({ amount: 5000, reason: 'Changed their mind' });
    expect(refund.status).toBe(201);
    expect(refund.body.refund || refund.body).toMatchObject({ status: 'processed' });
    const order = await db.Order.findByPk(sale.orderId);
    expect(order.financialState).toBe('partially_refunded');
  });
});

describe('the till in Analytics', () => {
  const week = () => ({ from: new Date(Date.now() - 7 * 86400000).toISOString(), to: new Date(Date.now() + 60000).toISOString() });
  const report = async (name) => (await api('get', `/analytics/reports/list/${name}`).query(week())).body.report;

  async function seed() {
    const other = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { price: 2000, stock: 10 });
    const shop = await addLocation('Downtown shop');
    await place(shop, 5);
    const home = await main();
    const operator = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'order_operator', 'Salma');
    await ring({ locationId: shop.id, items: [{ variantId: ctx.variant.id, quantity: 2 }], paymentMethod: 'card' }); // 10000
    await ring({ locationId: home.id, items: [{ variantId: other.variant.id, quantity: 1 }], paymentMethod: 'card' }, operator.accessToken); // 2000
    await ring({ locationId: home.id, items: [{ variantId: other.variant.id, quantity: 2 }], paymentMethod: 'card' }, operator.accessToken); // 4000
    return { shop, home };
  }

  it('splits till sales by location and by member', async () => {
    const { home } = await seed();
    const byLocation = await report('pos_sales_by_location');
    expect(byLocation.columns.map((c) => c.key)).toEqual(['location', 'sales', 'orders', 'units', 'averageSale']);
    expect(byLocation.rows).toEqual([
      { location: 'Downtown shop', sales: 10000, orders: 1, units: 2, averageSale: 10000 },
      { location: home.name, sales: 6000, orders: 2, units: 3, averageSale: 3000 },
    ]);
    const byStaff = await report('pos_sales_by_staff');
    expect(byStaff.rows.map((r) => [r.staff, r.sales, r.orders, r.units])).toEqual([
      [expect.any(String), 10000, 1, 2],
      ['Salma', 6000, 2, 3],
    ]);
  });

  it('answers the board card, and calls the channel pos', async () => {
    await seed();
    const res = await api('get', '/analytics/reports/board').query(week());
    expect(res.status).toBe(200);
    expect(res.body.report.pos).toMatchObject({ sales: 16000, orders: 3, units: 5, averageSale: 5333 });
    expect(res.body.report.pos.previous).toMatchObject({ sales: 0, orders: 0 });
    const channels = res.body.report.orders.channel.rows || res.body.report.orders.channel;
    expect(JSON.stringify(channels)).toContain('"pos"');

    env.storeFeatures.splice(env.storeFeatures.indexOf('pos'), 1);
    try {
      expect((await api('get', '/analytics/reports/board').query(week())).body.report.pos).toBeNull();
    } finally {
      env.storeFeatures.push('pos');
    }
  });
});
