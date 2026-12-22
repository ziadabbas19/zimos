'use strict';

// The store's own exchange rates (currencies/exchangeRates.js): written by the
// merchant, read by whoever reads the analytics, behind STORE_FEATURES
// report_currencies.

const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');

const FEATURE = 'report_currencies';
const ORIGINAL_FEATURES = [...env.storeFeatures];
const switchTo = (on) =>
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES.filter((name) => name !== FEATURE), ...(on ? [FEATURE] : []));
beforeAll(() => switchTo(true));
afterAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
});

const bearer = (t) => ({ Authorization: `Bearer ${t}` });

describe('/exchange-rates', () => {
  let ctx;
  let base;
  const call = (method, path, body, token = ctx.auth.accessToken) =>
    request(app)[method](`${base}${path}`).set(bearer(token)).send(body);

  beforeEach(async () => {
    switchTo(true);
    ctx = await setupWorkspaceWithProduct({ workspaceName: 'Rates Co' });
    base = `/api/v1/workspaces/${ctx.workspace.id}/exchange-rates`;
  });

  it('keeps a rate a currency, with who wrote it and when, and writes over it', async () => {
    expect((await call('get', '')).body).toEqual({ base: 'EGP', rates: [] });

    const first = await call('put', '/USD', { rate: 50 });
    expect(first.status).toBe(201);
    expect(first.body.rate).toMatchObject({ currency: 'USD', rate: 50, setBy: { id: ctx.auth.user.id, name: 'Test User' } });
    expect(new Date(first.body.rate.setAt).getTime()).toBeGreaterThan(Date.now() - 60000);

    await call('put', '/EUR', { rate: 54.123456 });
    const again = await call('put', '/USD', { rate: 48.5 });
    expect(again.status).toBe(200);
    expect(again.body.rate.rate).toBe(48.5);

    const list = await call('get', '');
    expect(list.body.base).toBe('EGP');
    expect(list.body.rates.map((r) => [r.currency, r.rate])).toEqual([
      ['EUR', 54.123456],
      ['USD', 48.5],
    ]);

    const audits = await db.AuditLog.findAll({ where: { workspaceId: ctx.workspace.id, action: 'exchange_rate.set' }, order: [['createdAt', 'ASC']] });
    expect(audits).toHaveLength(3);
    expect(audits[2].beforeState).toMatchObject({ currency: 'USD', rate: 50 });
    expect(audits[2].afterState).toMatchObject({ currency: 'USD', rate: 48.5 });
  });

  it('takes a rate away, and says so of one that is not there', async () => {
    await call('put', '/USD', { rate: 50 });
    expect((await call('delete', '/USD')).status).toBe(204);
    expect((await call('get', '')).body.rates).toEqual([]);
    const again = await call('delete', '/USD');
    expect(again.status).toBe(404);
    expect(await db.AuditLog.count({ where: { workspaceId: ctx.workspace.id, action: 'exchange_rate.remove' } })).toBe(1);
  });

  it('refuses the store’s own currency, an unknown code, one not in hundredths and a rate of nothing', async () => {
    for (const [path, body] of [
      ['/EGP', { rate: 1 }],
      ['/XYZ', { rate: 2 }],
      ['/usd', { rate: 2 }],
      ['/JPY', { rate: 0.3 }],
      ['/KWD', { rate: 160 }],
      ['/USD', { rate: 0 }],
      ['/USD', { rate: -5 }],
      ['/USD', { rate: 'fifty' }],
      ['/USD', {}],
    ]) {
      const res = await call('put', path, body);
      expect([path, body, res.status]).toEqual([path, body, 422]);
    }
    expect(await db.StoreExchangeRate.count()).toBe(0);
  });

  it('lets the analytics read the rates and only the store’s managers write them', async () => {
    await call('put', '/USD', { rate: 50 });
    const accountant = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'accountant');
    expect((await call('get', '', undefined, accountant.accessToken)).body.rates).toHaveLength(1);
    expect((await call('put', '/USD', { rate: 1 }, accountant.accessToken)).status).toBe(403);
    expect((await call('delete', '/USD', undefined, accountant.accessToken)).status).toBe(403);
    const confirmer = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'confirmation_agent');
    expect((await call('get', '', undefined, confirmer.accessToken)).status).toBe(403);
  });

  it('keeps each store’s rates to itself', async () => {
    await call('put', '/USD', { rate: 50 });
    const other = await setupWorkspaceWithProduct({ workspaceName: 'Other Rates Co' });
    const res = await request(app).get(`/api/v1/workspaces/${other.workspace.id}/exchange-rates`).set(bearer(other.auth.accessToken));
    expect(res.body.rates).toEqual([]);
    const theirs = await request(app).get(base).set(bearer(other.auth.accessToken));
    // Not a member there: the store is not found, as every other address of another store.
    expect(theirs.status).toBe(404);
  });

  it('lists no rate written against the store’s former currency', async () => {
    await call('put', '/USD', { rate: 50 });
    await db.Workspace.update({ defaultCurrency: 'SAR' }, { where: { id: ctx.workspace.id } });
    expect((await call('get', '')).body).toEqual({ base: 'SAR', rates: [] });
    // Written again, it is a rate of SAR now, new to this store's books.
    const res = await call('put', '/USD', { rate: 3.75 });
    expect(res.status).toBe(201);
    expect((await call('get', '')).body.rates.map((r) => [r.currency, r.rate])).toEqual([['USD', 3.75]]);
  });

  it('answers 404 on every address while report_currencies is off', async () => {
    switchTo(false);
    for (const [method, path, body] of [
      ['get', ''],
      ['put', '/USD', { rate: 50 }],
      ['delete', '/USD'],
    ]) {
      const res = await call(method, path, body);
      expect([method, path, res.status, res.body.error?.code]).toEqual([method, path, 404, 'FEATURE_UNAVAILABLE']);
    }
  });
});
