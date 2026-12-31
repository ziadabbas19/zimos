'use strict';

// Server-side ad-platform conversions (Meta CAPI, TikTok Events API,
// Snapchat CAPI, GA4 Measurement Protocol) for orders: the "server_pixels"
// integration (connect/read/disconnect, masked, encrypted — same shape as
// paymob.test.js/bosta.test.js) and marketing/pixelEvents.js firing
// unconditionally on order.created for whichever platforms have BOTH a
// public pixel id (workspaces.settings.tracking_pixels) and a secret
// configured. All four platforms are mocked with global.fetch — see
// src/modules/marketing/pixelProviders/*.js for the confirmed request shapes
// this mock plays back.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });

const META_PIXEL = '1234567890123';
const META_TOKEN = 'EAAG-meta-capi-token-0123456789';
const TIKTOK_PIXEL = 'ABCDEFGHIJ1234';
const TIKTOK_TOKEN = 'tiktok-capi-token-0123456789';
const SNAP_PIXEL = '11111111-2222-3333-4444-555555555555';
const SNAP_TOKEN = 'snapchat-capi-token-0123456789';
const GOOGLE_TAG = 'G-ABCD1234';
const GOOGLE_SECRET = 'google-mp-api-secret-012345';

const ALL_PIXELS = { meta: META_PIXEL, tiktok: TIKTOK_PIXEL, snapchat: SNAP_PIXEL, google_tag: GOOGLE_TAG };
const ALL_SECRETS = { metaAccessToken: META_TOKEN, tiktokAccessToken: TIKTOK_TOKEN, snapchatAccessToken: SNAP_TOKEN, googleApiSecret: GOOGLE_SECRET };

const realFetch = global.fetch;
let calls;
let unreachable; // hosts that do not answer at all
let failPlatform; // set by a test to make that platform's call fail

function jsonRes(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

beforeEach(() => {
  calls = [];
  failPlatform = null;
  unreachable = [];
  global.fetch = jest.fn(async (url, opts = {}) => {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: u, method: opts.method, body, headers: opts.headers || {} });
    if (unreachable.some((host) => u.includes(host))) throw new Error('ETIMEDOUT');

    if (u.includes('graph.facebook.com')) {
      if (failPlatform === 'meta') return jsonRes(500, { error: { message: 'Meta is down' } });
      return jsonRes(200, { events_received: 1, fbtrace_id: 'trace-meta' });
    }
    if (u.includes('business-api.tiktok.com')) {
      if (failPlatform === 'tiktok') return jsonRes(200, { code: 40001, message: 'Invalid Access-Token' });
      return jsonRes(200, { code: 0, message: 'OK', data: {} });
    }
    if (u.includes('tr.snapchat.com')) {
      if (failPlatform === 'snapchat') return jsonRes(401, { message: 'invalid access token' });
      return jsonRes(200, { request_status: 'success' });
    }
    if (u.includes('google-analytics.com')) {
      if (failPlatform === 'google') return jsonRes(403, { error: 'forbidden' });
      return jsonRes(204, null);
    }
    return jsonRes(404, { message: 'not mocked' });
  });
});
afterAll(() => {
  global.fetch = realFetch;
});

async function waitForCallCount(n) {
  for (let i = 0; i < 40; i += 1) {
    if (calls.length >= n) return calls;
    await new Promise((r) => setTimeout(r, 100));
  }
  return calls;
}

async function setPixels(token, workspaceId, pixels) {
  const res = await request(app)
    .patch(`/api/v1/workspaces/${workspaceId}`)
    .set(bearer(token))
    .send({ settings: { tracking_pixels: pixels } });
  if (res.status !== 200) throw new Error(`setPixels failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

function putServerPixels(token, workspaceId, secrets) {
  return request(app).put(`/api/v1/workspaces/${workspaceId}/server-pixels/integration`).set(bearer(token)).send(secrets);
}

/** The four pixels as the store's Pixels page adds them, each with its server token. */
async function addPixels(token, workspaceId) {
  const pixels = [['meta', META_PIXEL, META_TOKEN], ['tiktok', TIKTOK_PIXEL, TIKTOK_TOKEN], ['snapchat', SNAP_PIXEL, SNAP_TOKEN], ['google', GOOGLE_TAG, GOOGLE_SECRET]];
  for (const [platform, pixelId, capiToken] of pixels) {
    const res = await request(app).post(`/api/v1/workspaces/${workspaceId}/tracking-pixels`).set(bearer(token)).send({ platform, pixelId, capiEnabled: true, capiToken });
    if (res.status !== 201) throw new Error(`addPixels failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
}

async function placeOrder(token, workspaceId, variantId) {
  const res = await request(app)
    .post(`/api/v1/workspaces/${workspaceId}/orders`)
    .set(bearer(token))
    .set('Idempotency-Key', `pixel-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({
      items: [{ variantId, quantity: 1 }],
      contact: { fullName: 'Nour Hassan', phone: '01055559999', email: 'nour@example.com' },
      shippingAddress: { country: 'EG', city: 'Giza', addressLine: '9 Pyramids Road', province: 'Giza' },
      paymentMethod: 'cod',
    });
  if (res.status !== 201) throw new Error(`placeOrder failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.order;
}

describe('server_pixels integration (connect/read/disconnect)', () => {
  it('connects, reads back masked, stores encrypted, and disconnects', async () => {
    const { auth, workspace } = await setupWorkspaceWithProduct();

    const connectRes = await putServerPixels(auth.accessToken, workspace.id, ALL_SECRETS);
    expect(connectRes.status).toBe(200);
    expect(connectRes.body.integration).toMatchObject({
      connected: true,
      platforms: {
        meta: { configured: true, accessTokenMask: `••••${META_TOKEN.slice(-4)}`, testEventCodeSet: false },
        tiktok: { configured: true, accessTokenMask: `••••${TIKTOK_TOKEN.slice(-4)}` },
        snapchat: { configured: true, accessTokenMask: `••••${SNAP_TOKEN.slice(-4)}` },
        google: { configured: true, apiSecretMask: `••••${GOOGLE_SECRET.slice(-4)}` },
      },
    });
    expect(JSON.stringify(connectRes.body)).not.toContain(META_TOKEN);
    expect(JSON.stringify(connectRes.body)).not.toContain(TIKTOK_TOKEN);

    const row = await db.WorkspaceIntegration.findOne({ where: { workspaceId: workspace.id, provider: 'server_pixels' } });
    expect(row.secretsSealed).not.toContain(META_TOKEN);
    expect(row.secretsSealed).not.toContain(GOOGLE_SECRET);

    const readRes = await request(app).get(`/api/v1/workspaces/${workspace.id}/server-pixels/integration`).set(bearer(auth.accessToken));
    expect(readRes.status).toBe(200);
    expect(readRes.body.integration.platforms.meta.configured).toBe(true);

    // Clearing just Meta (empty string) leaves the other three untouched.
    const clearMeta = await putServerPixels(auth.accessToken, workspace.id, { metaAccessToken: '' });
    expect(clearMeta.status).toBe(200);
    expect(clearMeta.body.integration.platforms.meta.configured).toBe(false);
    expect(clearMeta.body.integration.platforms.tiktok.configured).toBe(true);

    const disconnectRes = await request(app).delete(`/api/v1/workspaces/${workspace.id}/server-pixels/integration`).set(bearer(auth.accessToken));
    expect(disconnectRes.body).toEqual({ disconnected: true });
    const afterRes = await request(app).get(`/api/v1/workspaces/${workspace.id}/server-pixels/integration`).set(bearer(auth.accessToken));
    expect(afterRes.body.integration.connected).toBe(false);
  });
});

describe('pixelEvents on order.created', () => {
  it('calls none of the platforms, and does not error, when server_pixels is not configured at all', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct();
    await setPixels(auth.accessToken, workspace.id, ALL_PIXELS);
    // No PUT /server-pixels/integration at all -> no integration row.
    calls = [];

    const order = await placeOrder(auth.accessToken, workspace.id, variant.id);
    await new Promise((r) => setTimeout(r, 300));

    expect(order.id).toBeTruthy();
    expect(calls).toHaveLength(0);
    expect(await db.WorkspaceIntegration.count({ where: { workspaceId: workspace.id, provider: 'server_pixels' } })).toBe(0);
  });

  it('does not fire for order.cancelled (only order.created maps to a purchase conversion)', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct();
    await addPixels(auth.accessToken, workspace.id);
    const order = await placeOrder(auth.accessToken, workspace.id, variant.id);
    expect(await waitForCallCount(4)).toHaveLength(4);
    calls = [];

    const cancelRes = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders/${order.id}/cancel`)
      .set(bearer(auth.accessToken))
      .send({ reason: 'customer changed their mind' });
    expect(cancelRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toHaveLength(0);
  });

  it('reports the order again when no platform could be reached, and only once when one was', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct();
    await addPixels(auth.accessToken, workspace.id);
    const sentAt = async (id) => (await db.Order.findByPk(id)).purchaseEventSentAt;
    const again = (id) => require('../../src/modules/marketing/pixelEvents').run(workspace.id, 'order.created', id);

    unreachable = ['graph.facebook.com', 'business-api.tiktok.com', 'tr.snapchat.com', 'google-analytics.com'];
    const order = await placeOrder(auth.accessToken, workspace.id, variant.id);
    await waitForCallCount(4);
    for (let i = 0; i < 40 && (await sentAt(order.id)); i += 1) await new Promise((r) => setTimeout(r, 50));
    // Not marked as reported, and the job fails, so the queue runs it again.
    await expect(again(order.id)).rejects.toThrow('No ad platform could be reached');
    expect(await sentAt(order.id)).toBeNull();

    calls = [];
    unreachable = ['graph.facebook.com'];
    expect((await again(order.id)).filter((r) => r.ok)).toHaveLength(3);
    // The same id every time: a platform that did hear the first one counts it once.
    expect(calls.find((c) => c.url.includes('graph.facebook.com')).body.data[0].event_id).toBe(order.id);
    expect(await sentAt(order.id)).toBeTruthy();
    calls = [];
    await again(order.id);
    expect(calls).toHaveLength(0);
  });
});
