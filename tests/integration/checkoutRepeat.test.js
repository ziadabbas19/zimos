'use strict';

// One cart makes one order: sent again from another tab, or because the first
// answer never arrived, it is answered with the order it became.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');

const CONTACT = { fullName: 'Cart Shopper', phone: '01012345678' };
const ADDRESS = { country: 'EG', province: 'Cairo', city: 'Cairo', addressLine: '1 Cart St' };

async function storeWithCart() {
  const ctx = await setupWorkspaceWithProduct({ stock: 20, price: 10000 });
  const store = `/api/v1/store/${ctx.workspace.id}`;
  const cart = await request(app).post(`${store}/cart`).send({});
  const token = cart.body.guestToken;
  await request(app).post(`${store}/cart/items`).set('X-Cart-Token', token).send({ variantId: ctx.variant.id, quantity: 2 }).expect(201);
  let n = 0;
  const checkout = (body = {}) =>
    request(app)
      .post(`${store}/checkout`)
      .set('X-Cart-Token', token)
      .set('Idempotency-Key', `cart-${token}-${(n += 1)}`)
      .send({ contact: CONTACT, shippingAddress: ADDRESS, paymentMethod: 'cod', ...body });
  return { ...ctx, store, token, checkout };
}

describe('the same cart ordered more than once', () => {
  it('open in several tabs makes one order, and every tab gets it', async () => {
    const { workspace, variant, checkout } = await storeWithCart();
    const results = await Promise.all(Array.from({ length: 4 }, () => checkout()));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(new Set(results.map((r) => r.body.order.id)).size).toBe(1);
    for (const r of results) expect(r.body.order.items).toHaveLength(1);
    expect(await db.Order.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect((await db.ProductVariant.findByPk(variant.id)).reservedStock).toBe(2);
  });

  it('pressed again after a lost answer gets the first order back, without the fields only the store sees', async () => {
    const { workspace, checkout } = await storeWithCart();
    const first = await checkout();
    const again = await checkout();
    expect(again.status).toBe(201);
    expect(again.body.order).toMatchObject({ id: first.body.order.id, orderNumber: first.body.order.orderNumber, totalAmount: first.body.order.totalAmount });
    expect(again.body.order).not.toHaveProperty('customerId');
    expect(await db.Order.count({ where: { workspaceId: workspace.id } })).toBe(1);
  });

  it('is not given for other details, a cancelled order or an old one: the cart is gone', async () => {
    const { workspace, checkout } = await storeWithCart();
    const first = await checkout();
    for (const body of [{ contact: { ...CONTACT, phone: '01099999999' } }, { shippingAddress: { ...ADDRESS, addressLine: '2 Other St' } }, { discountCode: 'SAVE' }]) {
      const res = await checkout(body);
      expect([res.status, res.body.error.code]).toEqual([404, 'CART_NOT_FOUND']);
    }
    await db.sequelize.query(`UPDATE orders SET created_at = now() - interval '2 hours' WHERE id = :id`, { replacements: { id: first.body.order.id } });
    expect((await checkout()).body.error.code).toBe('CART_NOT_FOUND');
    await db.sequelize.query(`UPDATE orders SET created_at = now(), cancelled_at = now() WHERE id = :id`, { replacements: { id: first.body.order.id } });
    expect((await checkout()).body.error.code).toBe('CART_NOT_FOUND');
    expect(await db.Order.count({ where: { workspaceId: workspace.id } })).toBe(1);
  });

  it('sent again under the same key after the answer broke, it is answered with the order it had placed', async () => {
    const { workspace, store, variant } = await storeWithCart();
    const buyNow = () =>
      request(app)
        .post(`${store}/checkout`)
        .set('Idempotency-Key', 'buy-now-lost')
        .send({ item: { variantId: variant.id, quantity: 1 }, contact: CONTACT, shippingAddress: ADDRESS, paymentMethod: 'cod' });
    const placed = await buyNow();
    expect(placed.status).toBe(201);
    const row = { workspaceId: workspace.id, key: 'buy-now-lost' };
    while (!(await db.IdempotencyKey.findOne({ where: { ...row, status: 'completed' } }))) await new Promise((resolve) => setTimeout(resolve, 20));
    await db.IdempotencyKey.update({ status: 'failed', responseStatus: null, responseBody: { orderId: placed.body.order.id } }, { where: row });
    const again = await buyNow();
    expect(again.status).toBe(201);
    expect(again.body.order).toMatchObject({ id: placed.body.order.id, orderNumber: placed.body.order.orderNumber, totalAmount: placed.body.order.totalAmount });
    expect(again.body.order).not.toHaveProperty('customerId');
    expect(await db.Order.count({ where: { workspaceId: workspace.id } })).toBe(1);
  });

  it('a refused order leaves the cart open, so it can be ordered', async () => {
    const { variant, checkout } = await storeWithCart();
    await db.ProductVariant.update({ stockOnHand: 1 }, { where: { id: variant.id } });
    expect((await checkout()).body.error.code).toBe('INSUFFICIENT_STOCK');
    await db.ProductVariant.update({ stockOnHand: 5 }, { where: { id: variant.id } });
    expect((await checkout()).status).toBe(201);
  });
});
