'use strict';

// STORE_FEATURES without analytics_board: the board, the explorer, the member's
// arrangement and the targets answer 404, and the reports beside them do not.

const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');

const ORIGINAL_FEATURES = [...env.storeFeatures];
beforeAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES.filter((name) => name !== 'analytics_board'));
});
afterAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
});

describe('/analytics/reports with the board switched off', () => {
  let ctx;
  const call = (method, path, body) =>
    request(app)
      [method](`/api/v1/workspaces/${ctx.workspace.id}/analytics/reports${path}`)
      .set({ Authorization: `Bearer ${ctx.auth.accessToken}` })
      .send(body);

  beforeEach(async () => {
    ctx = await setupWorkspaceWithProduct({ workspaceName: 'Board Off Co' });
  });

  it('answers 404 on every address of the board', async () => {
    for (const [method, path, body] of [
      ['get', '/board'],
      ['get', '/explore?by=product'],
      ['get', '/board-layout'],
      ['put', '/board-layout', { cards: [] }],
      ['delete', '/board-layout'],
      ['get', '/targets'],
      ['get', '/list/abc_products'],
      ['get', '/pins'],
      ['put', '/pins', { pins: [] }],
      ['put', '/targets', { orders: 10 }],
    ]) {
      const res = await call(method, path, body);
      expect([method, path, res.status, res.body.error?.code]).toEqual([method, path, 404, 'FEATURE_UNAVAILABLE']);
    }
  });

  it('leaves the reports beside it as they were', async () => {
    for (const path of ['/sales', '/products', '/delivery', '/customers', '/insights']) {
      expect([path, (await call('get', path)).status]).toEqual([path, 200]);
    }
  });
});
