'use strict';

// POST /profit/ads/sync called a syncSpend that was never defined (a 500 on
// every call) and nothing called it: the route is gone, and spend comes in by
// hand or from a CSV.

const { app, request, registerAndActivate, createWorkspace } = require('../helpers/factories');
const db = require('../../src/db/models');
const profitRoutes = require('../../src/modules/profit/profitRoutes');

describe('ad spend sync', () => {
  it('is no longer a route', () => {
    const paths = profitRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
    expect(paths).not.toContain('/ads/sync');
    expect(paths).toContain('/ad-spend/import');
  });

  it('answers 404, not 500, for an owner', async () => {
    const owner = await registerAndActivate();
    const workspace = await createWorkspace(owner.accessToken, 'Ads Co');
    const res = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/profit/ads/sync`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(res.status).toBe(404);
  });

  it('imports a spend in hundredths whatever the store\'s currency, as one typed by hand is', async () => {
    const owner = await registerAndActivate();
    const workspace = await createWorkspace(owner.accessToken, 'Kuwait Co');
    await db.Workspace.update({ defaultCurrency: 'KWD' }, { where: { id: workspace.id } });
    const res = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/profit/ad-spend/import`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ csv: 'date,campaign name,spend\n2026-12-20,Winter,13.5\n', defaultPlatform: 'meta' });
    expect(res.status).toBe(200);
    const list = await request(app)
      .get(`/api/v1/workspaces/${workspace.id}/profit/ad-spend`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(list.body).toMatchObject({ totalSpendAmount: 1350, currency: 'KWD' });
  });
});
