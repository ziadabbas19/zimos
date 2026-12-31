'use strict';

// Two settings pages saved at the same moment (workspaces/workspaceSettings.js):
// settings and theme_settings are one JSON value each, and neither save may
// write back what the other had just changed.

const env = require('../../src/config/env');
const { app, request, registerAndActivate, createWorkspace, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const FEATURES = [
  'gift_options',
  'holiday_mode',
  'shopper_accounts',
  'store_credit',
  'customer_referrals',
  'gift_cards',
  'loyalty',
  'shopper_returns',
  'scheduled_reports',
  'vip_tiers',
];
const before = [...env.storeFeatures];
beforeAll(() => env.storeFeatures.push(...FEATURES));
afterAll(() => env.storeFeatures.splice(0, env.storeFeatures.length, ...before));

async function setup() {
  const owner = await registerAndActivate();
  const workspace = await createWorkspace(owner.accessToken, 'Two Tabs');
  return { owner, id: workspace.id, base: `/api/v1/workspaces/${workspace.id}`, H: bearer(owner.accessToken) };
}

/** Sends the request while another save of the same row is written but not finished, then lets that one finish. */
async function whileSaving(sql, id, send) {
  const transaction = await db.sequelize.transaction();
  await db.sequelize.query(sql, { bind: { id }, transaction });
  const pending = send().then((res) => res);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await transaction.commit();
  return pending;
}

const OTHER_PAGE = `UPDATE workspaces SET settings = settings || '{"other_page": {"kept": true}}', theme_settings = theme_settings || '{"header": {"kept": true}}' WHERE id = $id`;

describe('two settings saved at the same moment', () => {
  const holiday = { enabled: true, mode: 'pause', from: null, until: null, shipsFrom: null, message: null };
  it.each([
    ['the main settings form', 'patch', '', { settings: { free_shipping_threshold_amount: 50000 } }, 'free_shipping_threshold_amount'],
    ['the account page', 'put', '/account-settings', { contactFormEmail: 'hi@shop.com' }, 'account'],
    ['the store app', 'put', '/store-app', { enabled: true }, 'store_app'],
    ['gift options', 'put', '/gift-options', { enabled: true }, 'gift_options'],
    ['holiday mode', 'put', '/holiday-mode', holiday, 'holiday_mode'],
    ['shopper accounts', 'put', '/shopper-accounts', { enabled: true }, 'shopper_accounts'],
    ['store credit', 'put', '/store-credit/settings', { enabled: true }, 'store_credit'],
    ['customer referrals', 'put', '/customer-referrals', { enabled: true, friend: { percentOff: 10 }, referrer: { type: 'store_credit', amount: 5000 } }, 'customer_referrals'],
    ['gift cards', 'put', '/gift-cards/settings', { productIds: [], validityDays: 90 }, 'gift_cards'],
    ['loyalty points', 'put', '/loyalty', { enabled: false }, 'loyalty'],
    ['returns by shoppers', 'put', '/shopper-returns', { enabled: true }, 'shopper_returns'],
    ['scheduled reports', 'put', '/scheduled-reports', { daily: { enabled: false }, weekly: { enabled: false }, recipientUserIds: [] }, 'scheduled_reports'],
    ['shipping options', 'put', '/shipping/options', { extra: [] }, 'shipping_options'],
    ['VIP tiers', 'put', '/vip-tiers', { enabled: false, basis: 'spent', tiers: [] }, 'vip_tiers'],
    ['the order emails’ sender', 'put', '/order-emails/sender', { fromName: 'Two Tabs', replyTo: null }, 'order_email_sender'],
  ])('%s keeps what the other page saved', async (_name, method, path, body, key) => {
    const s = await setup();
    const res = await whileSaving(OTHER_PAGE, s.id, () => request(app)[method](`${s.base}${path}`).set(s.H).send(body));
    expect(res.status).toBe(200);
    const { settings } = await db.Workspace.findByPk(s.id);
    expect(settings[key]).toBeDefined();
    expect(settings.other_page).toEqual({ kept: true });
  });

  it.each([
    ['switching the theme', '/themes/original/activate', 'storeTheme'],
    ['resetting the look', '/themes/current/reset', 'primaryColor'],
  ])('%s keeps the rest of the look', async (_name, path, gone) => {
    const s = await setup();
    await db.Workspace.update({ themeSettings: { storeTheme: 'tuned', primaryColor: '#112233' } }, { where: { id: s.id } });
    const res = await whileSaving(OTHER_PAGE, s.id, () => request(app).post(`${s.base}${path}`).set(s.H).send({}));
    expect(res.status).toBe(200);
    const { themeSettings } = await db.Workspace.findByPk(s.id);
    expect(themeSettings[gone]).toBeUndefined();
    expect(themeSettings.header).toEqual({ kept: true });
  });

  it("a funnel's settings keep what another save of them wrote", async () => {
    const s = await setup();
    const { funnel } = (await request(app).post(`${s.base}/funnels`).set(s.H).send({ name: 'Two Tabs' })).body;
    const res = await whileSaving(
      `UPDATE funnels SET settings = coalesce(settings, '{}') || '{"description": "from the other tab"}' WHERE id = $id`,
      funnel.id,
      () => request(app).patch(`${s.base}/funnels/${funnel.id}/settings`).set(s.H).send({ title: 'Mine' })
    );
    expect(res.status).toBe(200);
    expect((await db.Funnel.findByPk(funnel.id)).settings).toMatchObject({ title: 'Mine', description: 'from the other tab' });
  });
});

describe('turning tax on or off', () => {
  it('takes tax.manage, as the tax rates do; an editor still saves the rest', async () => {
    const s = await setup();
    const editor = await addMemberWithRole(s.owner.accessToken, s.id, 'editor');
    const patch = (H, body) => request(app).patch(s.base).set(H).send(body);

    expect((await patch(bearer(editor.accessToken), { settings: { tax_enabled: false } })).status).toBe(403);
    expect((await db.Workspace.findByPk(s.id)).settings.tax_enabled).toBeUndefined();
    expect((await patch(bearer(editor.accessToken), { tagline: 'Still mine to change' })).status).toBe(200);
    expect((await patch(s.H, { settings: { tax_enabled: false } })).status).toBe(200);
    expect((await db.Workspace.findByPk(s.id)).settings.tax_enabled).toBe(false);
  });
});
