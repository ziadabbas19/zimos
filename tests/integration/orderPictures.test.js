'use strict';

// The products' pictures on a page of the orders list (orders/orderPictures.js).

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const key = () => `op-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function order(ctx) {
  const res = await request(app)
    .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
    .set('Idempotency-Key', key())
    .send({
      item: { variantId: ctx.variant.id, quantity: 1 },
      contact: { fullName: 'Picture Test Buyer', phone: '01088880001' },
      shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '12 Tahrir St.' },
      paymentMethod: 'cod',
    });
  return res.body.order.id;
}

describe('order pictures', () => {
  it("gives each product's first picture, for the store's own orders only", async () => {
    const mine = await setupWorkspaceWithProduct();
    const other = await setupWorkspaceWithProduct();
    await db.Product.update(
      { media: [{ alt: 'x' }, { url: 'https://cdn.example.com/a.webp' }, { url: 'https://cdn.example.com/b.webp' }] },
      { where: { id: mine.product.id } }
    );
    await db.Product.update({ media: [{ url: 'https://cdn.example.com/other.webp' }] }, { where: { id: other.product.id } });
    const [a, b] = [await order(mine), await order(other)];

    const res = await request(app).get(`/api/v1/workspaces/${mine.workspace.id}/orders/pictures?ids=${a},${b}`).set(bearer(mine.auth.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.pictures).toEqual({ [mine.product.id]: 'https://cdn.example.com/a.webp' });

    expect((await request(app).get(`/api/v1/workspaces/${mine.workspace.id}/orders/pictures?ids=nope`).set(bearer(mine.auth.accessToken))).status).toBe(422);
  });
});
