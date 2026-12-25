'use strict';

// Several pixels of one platform, one per ad account: added together, each loaded on the store and each sent its events.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const eventLog = require('../../src/modules/marketing/pixelEventLog');
const pixels = require('../../src/modules/marketing/trackingPixelService');

const META = ['111111111111111', '222222222222222', '333333333333333'];

async function store() {
  const ctx = await setupWorkspaceWithProduct();
  return { ...ctx, H: { Authorization: `Bearer ${ctx.auth.accessToken}` }, base: `/api/v1/workspaces/${ctx.workspace.id}/tracking-pixels` };
}

describe('many pixels of one platform', () => {
  it('are added together with their names, and all are loaded and sent to', async () => {
    const { workspace, H, base } = await store();
    const res = await request(app)
      .post(`${base}/bulk`)
      .set(H)
      .send({ pixels: META.map((pixelId, i) => ({ platform: 'meta', pixelId, label: `Account ${i + 1}`, capiEnabled: true, capiToken: `token-for-account-${i + 1}` })) });
    expect(res.status).toBe(201);
    expect(res.body.pixels.map((p) => [p.pixelId, p.label])).toEqual(META.map((id, i) => [id, `Account ${i + 1}`]));

    expect((await pixels.publicPixels(workspace.id)).map((p) => p.pixelId).sort()).toEqual(META);
    const targets = await pixels.serverPixelsFor(workspace.id, { funnelId: null, productIds: [] });
    expect(targets.map((t) => [t.pixel.pixelId, t.token]).sort()).toEqual(META.map((id, i) => [id, `token-for-account-${i + 1}`]));
  });

  it('are told apart by their names in the event log', async () => {
    const { workspace, H, base } = await store();
    const res = await request(app).post(base).set(H).send({ platform: 'meta', pixelId: META[0], label: 'Gulf account' });
    const pixel = await db.TrackingPixel.findByPk(res.body.pixel.id);
    await eventLog.record({ pixel, eventName: 'purchase', ok: true });
    const log = await request(app).get(`${base}/events`).set(H);
    expect(log.body.events.map((e) => [e.pixelId, e.label])).toEqual([[META[0], 'Gulf account']]);
    await pixel.destroy();
    expect((await eventLog.list(workspace.id, { limit: 5 })).events.map((e) => e.label)).toEqual([null]);
  });

  it('are all refused when one is wrong, and it says which', async () => {
    const { workspace, H, base } = await store();
    expect((await request(app).post(base).set(H).send({ platform: 'meta', pixelId: META[0] })).status).toBe(201);
    const res = await request(app)
      .post(`${base}/bulk`)
      .set(H)
      .send({ pixels: [META[1], META[0], 'not-a-number', META[1]].map((pixelId) => ({ platform: 'meta', pixelId })) });
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d) => d.field)).toEqual(['pixels.1.pixelId', 'pixels.2.pixelId', 'pixels.3.pixelId']);
    expect(await db.TrackingPixel.count({ where: { workspaceId: workspace.id } })).toBe(1);
  });

  it('are sent to a few at a time, the results in the order of the pixels', async () => {
    let running = 0;
    let most = 0;
    const out = await pixels.sendToAll([...Array(12).keys()], async (n) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 12 - n));
      running -= 1;
      return n;
    });
    expect(out).toEqual([...Array(12).keys()]);
    expect(most).toBe(5);
  });
});
