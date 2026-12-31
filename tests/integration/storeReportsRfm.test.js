'use strict';

// Store reports (modules/storeReports, STORE_FEATURES store_reports) and RFM customer scores
// (modules/rfm, STORE_FEATURES rfm): read-only, from the tables we have.

const { app, request, setupWorkspaceWithProduct, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');

afterEach(() => {
  env.storeFeatures.length = 0;
});

async function storeWithDeliveredOrders() {
  const ctx = await setupWorkspaceWithProduct({ price: 10000, stock: 50 });
  const H = { Authorization: `Bearer ${ctx.auth.accessToken}` };
  await db.ProductVariant.update({ costAmount: 4000 }, { where: { id: ctx.variant.id } });
  const buy = async (phone, quantity) => {
    const res = await request(app)
      .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
      .set('Idempotency-Key', `rep-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      .set('User-Agent', 'Mozilla/5.0 (test)')
      .send({ item: { variantId: ctx.variant.id, quantity }, contact: { fullName: `Buyer ${phone}`, phone }, paymentMethod: 'cod' });
    await db.Order.update({ fulfillmentState: 'fulfilled' }, { where: { id: res.body.order.id } });
    return res.body.order.id;
  };
  await buy('01018180001', 1);
  await buy('01018180001', 2);
  await buy('01018180002', 1);
  return { ...ctx, H };
}

describe('store reports and RFM', () => {
  it('off: both answer 404', async () => {
    const { workspace, H } = await setupWorkspaceWithProduct().then((c) => ({ ...c, H: { Authorization: `Bearer ${c.auth.accessToken}` } }));
    for (const path of ['rfm', 'store-reports/tax']) {
      const res = await request(app).get(`/api/v1/workspaces/${workspace.id}/${path}`).set(H);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
    }
  });

  it('on: every report runs on our tables', async () => {
    env.storeFeatures.push('store_reports');
    const { workspace, H } = await storeWithDeliveredOrders();
    const base = `/api/v1/workspaces/${workspace.id}/store-reports`;
    for (const path of ['tax', 'inventory-value', 'slow-stock', 'discounts', 'order-heatmap', 'sales-by-collection', 'sales-by-option', 'returns']) {
      const res = await request(app).get(`${base}/${path}`).set(H);
      expect([path, res.status]).toEqual([path, 200]);
    }
    const value = await request(app).get(`${base}/inventory-value`).set(H);
    expect(value.body.totals.withoutCost).toBe(0);
    expect(Number(value.body.totals.value)).toBeGreaterThan(0);
    const csv = await request(app).get(`${base}/inventory-value`).query({ format: 'csv' }).set(H);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
  });

  it("a product's cost and margin take financial_reports.view", async () => {
    env.storeFeatures.push('store_reports');
    const { auth, workspace, H } = await storeWithDeliveredOrders();
    const member = await addMemberWithRole(auth.accessToken, workspace.id, 'editor');
    const role = await db.Role.create({ workspaceId: workspace.id, key: 'analyst', name: 'Analyst', permissions: ['analytics.view'] });
    await db.Membership.update({ roleId: role.id }, { where: { workspaceId: workspace.id, userId: member.userId } });
    const analyst = { Authorization: `Bearer ${member.accessToken}` };
    const get = async (path, headers, query = {}) => {
      const res = await request(app).get(`/api/v1/workspaces/${workspace.id}/${path}`).query(query).set(headers);
      expect([path, res.status]).toEqual([path, 200]);
      return res;
    };

    expect((await get('analytics/reports/products', H)).body.report.products[0].margin).toBe(24000);
    const [row] = (await get('analytics/reports/products', analyst)).body.report.products;
    expect(row.sales).toBe(40000);
    expect(row).not.toHaveProperty('margin');

    // A sale long ago: slow stock, worth its cost.
    await db.sequelize.query(`UPDATE orders SET created_at = now() - interval '200 days' WHERE workspace_id = $ws`, { bind: { ws: workspace.id } });
    const query = { includeNew: true };
    expect((await get('store-reports/slow-stock', H, query)).body.variants[0].unitCost).toBe('4000');
    const slow = (await get('store-reports/slow-stock', analyst, query)).body;
    expect(slow.variants[0]).toMatchObject({ unitCost: null, valueTiedUp: null });
    expect(slow.variants[0].freeUnits).toBeGreaterThan(0);
    expect(slow.totals.valueTiedUp).toBeNull();
    const csv = (await get('store-reports/slow-stock', analyst, { ...query, format: 'csv' })).text;
    expect(csv).not.toMatch(/unitCost|valueTiedUp/);
  });

  it('on: RFM scores the customers with delivered orders', async () => {
    env.storeFeatures.push('rfm');
    const { workspace, H } = await storeWithDeliveredOrders();
    const summary = await request(app).get(`/api/v1/workspaces/${workspace.id}/rfm`).set(H);
    expect(summary.status).toBe(200);
    expect(summary.body.total).toBe(2);
    const list = await request(app).get(`/api/v1/workspaces/${workspace.id}/rfm/customers`).set(H);
    expect(list.body.customers).toHaveLength(2);
    expect(list.body.customers[0]).toMatchObject({ orders: 2, spent: '30000' });
    const one = await request(app).get(`/api/v1/workspaces/${workspace.id}/rfm/customers/${list.body.customers[0].customerId}`).set(H);
    expect(one.body.rfm.scores).toEqual(expect.objectContaining({ r: expect.any(Number), f: expect.any(Number), m: expect.any(Number) }));
  });
});
