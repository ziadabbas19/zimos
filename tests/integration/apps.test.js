'use strict';

// The app library (modules/apps, STORE_FEATURES apps): what the store is connected to, and the
// features it removed from its menu, kept in workspaces.settings.apps.

const crypto = require('crypto');
const { app, request, registerAndActivate, createWorkspace, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { webhookApp } = require('../../src/modules/apps/appConnections');

const bearer = (account) => ({ Authorization: `Bearer ${account.accessToken}` });

describe('the app library', () => {
  let owner;
  let workspace;
  let url;
  const keys = [env.carriers.credentialsKey, env.payments.credentialsKey];
  beforeEach(async () => {
    env.storeFeatures.push('apps');
    env.carriers.credentialsKey = crypto.randomBytes(32).toString('base64');
    env.payments.credentialsKey = crypto.randomBytes(32).toString('base64');
    owner = await registerAndActivate();
    workspace = await createWorkspace(owner.accessToken);
    url = `/api/v1/workspaces/${workspace.id}/apps`;
  });
  afterEach(() => {
    env.storeFeatures.length = 0;
    [env.carriers.credentialsKey, env.payments.credentialsKey] = keys;
  });

  const put = (id, installed, account = owner) => request(app).put(`${url}/${id}`).set(bearer(account)).send({ installed });

  it('is not there while the server has not switched it on, and the bootstrap says nothing of it', async () => {
    env.storeFeatures.length = 0;
    const off = await request(app).get(url).set(bearer(owner));
    expect(off.status).toBe(404);
    const boot = await request(app).get(`/api/v1/workspaces/${workspace.id}/bootstrap`).set(bearer(owner));
    expect(boot.body.bootstrap.apps).toBeNull();
  });

  it('starts with everything installed; a removed one is kept, handed to the bootstrap, and comes back', async () => {
    const first = await request(app).get(url).set(bearer(owner));
    expect(first.body).toEqual({ apps: { removed: [] } });

    const removed = await put('blog', false);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ apps: { removed: ['blog'] }, stopped: false });
    // Twice is once.
    expect((await put('blog', false)).body.apps.removed).toEqual(['blog']);
    const boot = await request(app).get(`/api/v1/workspaces/${workspace.id}/bootstrap`).set(bearer(owner));
    expect(boot.body.bootstrap.apps).toEqual({ removed: ['blog'] });

    expect((await put('blog', true)).body.apps.removed).toEqual([]);
    const row = await db.Workspace.findByPk(workspace.id);
    expect(row.settings.apps).toBeUndefined();
  });

  it('removing a programme switches it off and keeps its rules; adding it back does not switch it on', async () => {
    const row = await db.Workspace.findByPk(workspace.id);
    await row.update({ settings: { ...row.settings, loyalty: { enabled: true, pointValue: 10 }, store_credit: { enabled: true }, currencyNote: 'kept' } });

    expect((await put('loyalty', false)).body.stopped).toBe(true);
    await row.reload();
    expect(row.settings.loyalty).toEqual({ enabled: false, pointValue: 10 });
    // Money the store owes its customers stays spendable, and nothing else in settings moves.
    expect(row.settings.store_credit).toEqual({ enabled: true });
    expect(row.settings.currencyNote).toBe('kept');

    await put('loyalty', true);
    await row.reload();
    expect(row.settings.loyalty.enabled).toBe(false);
  });

  it('removing the cart rewards switches the bar off', async () => {
    await db.CartRewardSettings.create({ workspaceId: workspace.id, enabled: true, tiers: [] });
    expect((await put('cart-rewards', false)).body.stopped).toBe(true);
    expect((await db.CartRewardSettings.findByPk(workspace.id)).enabled).toBe(false);
  });

  it('refuses an app it does not know, and a member who may not manage the store', async () => {
    expect((await put('orders', false)).status).toBe(422);
    const agent = await addMemberWithRole(owner.accessToken, workspace.id, 'confirmation_agent');
    expect((await put('blog', false, agent)).status).toBe(403);
    // The menu is drawn from it, so anyone in the store reads it.
    expect((await request(app).get(url).set(bearer(agent))).status).toBe(200);
  });

  it('says what each connection is doing, one word an app, the worst of several first', async () => {
    await db.TrackingPixel.create({ workspaceId: workspace.id, platform: 'meta', pixelId: '1234567890', isActive: true });
    await db.TrackingPixel.create({ workspaceId: workspace.id, platform: 'tiktok', pixelId: 'ABCDEFGHIJ1234567890', isActive: false });
    await db.StorePaymentMethod.create({ workspaceId: workspace.id, kind: 'instapay', label: 'InstaPay', accountNumber: 'shop@instapay', active: true });
    const key = (name, scopes) =>
      db.ApiKey.create({ workspaceId: workspace.id, name, scopes, keyPrefix: `zk_${name}`, secretHash: name.padEnd(64, '0'), createdByUserId: owner.userId });
    await key('Claude', ['mcp', 'products:read']);
    await key('ERP', ['orders:read']);
    const hook = (hookUrl, more = {}) =>
      db.WebhookEndpoint.create({ workspaceId: workspace.id, url: hookUrl, events: ['order.created'], signingSecret: 'whsec_x', isActive: true, ...more });
    await hook('https://script.google.com/macros/s/AK/exec?token=t');
    await hook('https://hooks.zapier.com/hooks/catch/1/a');
    await hook('https://hooks.zapier.com/hooks/catch/1/b', { isActive: false, disabledAt: new Date() });

    const res = await request(app).get(`${url}/connections`).set(bearer(owner));
    expect(res.status).toBe(200);
    expect(res.body.connections).toEqual({
      'pixel:meta': 'connected',
      'pixel:tiktok': 'paused',
      'manual:instapay': 'connected',
      'assistant:claude': 'connected',
      'api:key': 'connected',
      'webhook:google-sheets': 'connected',
      'webhook:zapier': 'attention',
    });
    expect(res.body.couriers).toContainEqual({ code: 'bosta', name: 'Bosta' });
    expect(res.body.gateways[0]).toEqual({ code: expect.any(String), name: expect.anything() });
    // Which apps, never their keys or addresses.
    expect(JSON.stringify(res.body)).not.toContain('token');
  });

  it('offers no courier or gateway on a server that cannot keep their keys', async () => {
    env.carriers.credentialsKey = '';
    env.payments.credentialsKey = '';
    const res = await request(app).get(`${url}/connections`).set(bearer(owner));
    expect(res.body).toMatchObject({ couriers: [], gateways: [] });
  });

  it("leaves out what the member's own screens would refuse", async () => {
    await db.TrackingPixel.create({ workspaceId: workspace.id, platform: 'meta', pixelId: '1234567890', isActive: true });
    const agent = await addMemberWithRole(owner.accessToken, workspace.id, 'confirmation_agent');
    const res = await request(app).get(`${url}/connections`).set(bearer(agent));
    expect(res.body).toEqual({ connections: {}, couriers: null, gateways: null });
  });
});

describe('which app a webhook address belongs to', () => {
  it.each([
    ['https://script.google.com/macros/s/AK/exec', 'google-sheets'],
    ['https://hooks.zapier.com/hooks/catch/1/a', 'zapier'],
    ['https://hook.eu2.make.com/abc', 'make'],
    ['https://n8n.shop.com/webhook/x', 'n8n'],
    ['https://shop.app.n8n.cloud/webhook/x', 'n8n'],
    ['https://notzapier.com/x', 'custom'],
    ['https://erp.shop.com/zimos', 'custom'],
  ])('%s is %s', (address, name) => expect(webhookApp(address)).toBe(name));
});
