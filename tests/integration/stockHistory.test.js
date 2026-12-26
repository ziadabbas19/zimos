'use strict';

// A product's stock history (inventory/stockHistory.js): every movement of its
// variants, newest first, with the order it was for — this store's only.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const history = (ctx, productId, query = '') =>
  request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/inventory/products/${productId}/history${query}`).set(bearer(ctx.auth.accessToken));

beforeEach(() => {
  env.storeFeatures.push('stock_history');
});
afterEach(() => {
  env.storeFeatures.length = 0;
});

describe('stock history', () => {
  it('lists the restock, the order that took a unit and a manual count, newest first, a page at a time', async () => {
    const ctx = await setupWorkspaceWithProduct({ stock: 5 });
    const restock = await request(app)
      .post(`/api/v1/workspaces/${ctx.workspace.id}/inventory/${ctx.variant.id}/restock`)
      .set(bearer(ctx.auth.accessToken))
      .send({ quantity: 10, reason: 'Delivery from the workshop' });
    expect(restock.status).toBe(200);
    const checkout = await request(app)
      .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
      .set('Idempotency-Key', `sh-${Date.now()}`)
      .send({
        item: { variantId: ctx.variant.id, quantity: 1 },
        contact: { fullName: 'History Buyer', phone: '01077771234' },
        shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '12 Tahrir St.' },
        paymentMethod: 'cod',
      });
    expect(checkout.status).toBe(201);
    const adjust = await request(app)
      .post(`/api/v1/workspaces/${ctx.workspace.id}/inventory/${ctx.variant.id}/adjust`)
      .set(bearer(ctx.auth.accessToken))
      .send({ delta: -2, reason: 'Counted on the shelf' });
    expect(adjust.status).toBe(200);

    const res = await history(ctx, ctx.product.id);
    expect(res.status).toBe(200);
    const { movements, nextOffset } = res.body;
    expect(nextOffset).toBeNull();
    expect(movements[0]).toMatchObject({ type: 'adjustment', quantityDelta: -2, reason: 'Counted on the shelf', variantId: ctx.variant.id });
    expect(movements[0].actorName).toBeTruthy();
    const reserve = movements.find((m) => m.type === 'reserve');
    expect(reserve).toMatchObject({ reservedDelta: 1, orderId: checkout.body.order.id, orderNumber: checkout.body.order.orderNumber });
    expect(movements.find((m) => m.reason === 'Delivery from the workshop')).toMatchObject({ type: 'restock', quantityDelta: 10 });
    // Newest first.
    const times = movements.map((m) => new Date(m.createdAt).getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    const first = await history(ctx, ctx.product.id, '?limit=1');
    expect(first.body.movements).toHaveLength(1);
    expect(first.body.nextOffset).toBe(1);
    const second = await history(ctx, ctx.product.id, '?limit=1&offset=1');
    expect(second.body.movements[0].id).not.toBe(first.body.movements[0].id);
  });

  it('shows nothing of another store, and never another store\'s order behind a reference', async () => {
    const mine = await setupWorkspaceWithProduct({ stock: 3 });
    const other = await setupWorkspaceWithProduct({ stock: 3 });
    // Another store's product: empty, not an error that says it exists.
    const res = await history(mine, other.product.id);
    expect(res.status).toBe(200);
    expect(res.body.movements).toEqual([]);

    // A movement of mine whose free-text reference names another store's order.
    const theirs = await request(app)
      .post(`/api/v1/store/${other.workspace.id}/checkout`)
      .set('Idempotency-Key', `sh-other-${Date.now()}`)
      .send({
        item: { variantId: other.variant.id, quantity: 1 },
        contact: { fullName: 'Other Buyer', phone: '01077771235' },
        shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '12 Tahrir St.' },
        paymentMethod: 'cod',
      });
    expect(theirs.status).toBe(201);
    await db.InventoryMovement.create({
      workspaceId: mine.workspace.id,
      variantId: mine.variant.id,
      type: 'adjustment',
      quantityDelta: 1,
      reason: 'Test',
      referenceType: 'order_edited',
      referenceId: theirs.body.order.id,
    });
    const mineRes = await history(mine, mine.product.id);
    expect(mineRes.body.movements[0]).toMatchObject({ reason: 'Test', orderId: null, orderNumber: null });

    expect((await history(mine, 'not-an-id')).status).toBe(422);

    env.storeFeatures.length = 0;
    expect((await history(mine, mine.product.id)).body.error.code).toBe('FEATURE_UNAVAILABLE');
  });
});
