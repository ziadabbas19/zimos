'use strict';

// "Refer & earn" (modules/referrals/merchantReferrals, STORE_FEATURES
// merchant_referrals): a store owner's own code, one an account, who may open
// the page and enter the code, and what a store that joined with it earns
// them. Charges are paid through the signed billing webhook, as in
// agentReferrals.test.js.

const { app, request, registerAndActivate, addMemberWithRole, addPlatformKeys, makePlatformUser } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const billingService = require('../../src/modules/billing/billingService');
const charges = require('../../src/modules/billing/subscriptionChargeService');
const { signPayload, SIGNATURE_HEADER } = require('../../src/modules/billing/gatewaySignature');
const { codeFor } = require('../../src/modules/referrals/merchantReferrals');

const TEST_SECRET = 'test_billing_webhook_secret_0123456789';
const ORIGINAL_SECRET = env.billing.webhookSecret;
// Starter: 29900 a month (billing/planPricing), USD. 30% of it.
const MONTHLY = 29900;
const SHARE = 8970;

let phones = 0;
/** A fresh account with a phone of its own (the factory gives everyone the same one). */
async function newPerson() {
  const person = await registerAndActivate();
  phones += 1;
  await db.User.update({ phone: `+2010${String(phones).padStart(8, '0')}` }, { where: { id: person.userId } });
  return person;
}

const bearer = (person) => ({ Authorization: `Bearer ${person.accessToken}` });

beforeEach(async () => {
  env.billing.webhookSecret = TEST_SECRET;
  env.storeFeatures.push('merchant_referrals');
  await billingService.seedDefaultPlans();
  await db.Plan.update({ maxStores: null }, { where: {} });
});

afterEach(() => {
  env.storeFeatures.length = 0;
  env.billing.referralCodesV2.enabled = false;
});

afterAll(() => {
  env.billing.webhookSecret = ORIGINAL_SECRET;
});

const openStore = (person, body = {}) => request(app).post('/api/v1/workspaces').set(bearer(person)).send({ name: 'Nile Store', ...body });
const page = (person, wid, query = '') => request(app).get(`/api/v1/workspaces/${wid}/merchant-referrals${query}`).set(bearer(person));
const makeCode = (person, wid) => request(app).post(`/api/v1/workspaces/${wid}/merchant-referrals/code`).set(bearer(person));

/** A store owner with their code made. */
async function referrer() {
  const person = await newPerson();
  const { body } = await openStore(person);
  const wid = body.workspace.id;
  const made = await makeCode(person, wid);
  if (made.status !== 201) throw new Error(`makeCode failed: ${made.status} ${JSON.stringify(made.body)}`);
  return { person, wid, code: made.body.code };
}

/** A new merchant whose store was opened with `code`, on Starter. */
async function joinedStore(code, name = 'Joined Store') {
  const person = await newPerson();
  const res = await openStore(person, { name, referralCode: code });
  if (res.status !== 201) throw new Error(`joinedStore failed: ${res.status} ${JSON.stringify(res.body)}`);
  const starter = await db.Plan.findOne({ where: { key: 'starter' } });
  await db.Subscription.update({ planId: starter.id, billingCycle: 'monthly' }, { where: { workspaceId: res.body.workspace.id } });
  return { person, wid: res.body.workspace.id };
}

async function pay(wid) {
  const { invoice } = await charges.createCharge(wid);
  const raw = JSON.stringify({ type: 'invoice.paid', data: { invoiceId: invoice.id } });
  const res = await request(app).post('/api/v1/billing/webhook').type('json').set(SIGNATURE_HEADER, signPayload(raw, TEST_SECRET)).send(raw);
  if (res.status !== 200) throw new Error(`pay failed: ${res.status} ${JSON.stringify(res.body)}`);
}

describe('the code', () => {
  it('is the store address and four letters, whatever the address holds', () => {
    expect(codeFor('nile-store')).toMatch(/^NILESTORE-[2-9A-HJKMNP-Z]{4}$/);
    expect(codeFor('a-very-long-store-address-here')).toMatch(/^AVERYLONGSTO-[2-9A-HJKMNP-Z]{4}$/);
    expect(codeFor('')).toMatch(/^ZIMOS-/);
  });

  it('is not there until it is asked for, then ready at once, and the same one ever after', async () => {
    const person = await newPerson();
    const { workspace } = (await openStore(person)).body;

    const before = await page(person, workspace.id);
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ code: null, active: false, share: { rateBp: 3000, payments: null }, totals: [], stores: [], total: 0 });
    expect(await db.ReferralCode.count()).toBe(0);

    const made = await makeCode(person, workspace.id);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ code: expect.stringMatching(/^NILESTORE.*-/), active: true, share: { rateBp: 3000, payments: null }, stores: [], total: 0 });

    const again = await makeCode(person, workspace.id);
    expect(again.status).toBe(200);
    expect(again.body.code).toBe(made.body.code);

    // The account's, not the store's: their second store shows it too.
    const second = (await openStore(person, { name: 'Second Store' })).body.workspace;
    expect((await page(person, second.id)).body.code).toBe(made.body.code);

    const row = await db.ReferralCode.findOne({ where: { code: made.body.code } });
    expect(row).toMatchObject({ agentId: person.userId, origin: 'merchant', approvalStatus: 'approved', active: true, label: 'Merchant: Nile Store' });
    // It makes nobody of them in the console.
    expect((await db.User.findByPk(person.userId)).platformRole).toBeNull();
  });

  it('is made once when it is asked for twice at once', async () => {
    const person = await newPerson();
    const { workspace } = (await openStore(person)).body;
    const both = await Promise.all([makeCode(person, workspace.id), makeCode(person, workspace.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0].body.code).toBe(both[1].body.code);
    expect(await db.ReferralCode.count({ where: { agentId: person.userId } })).toBe(1);
  });

  it('is only for the owner of the store, and only while the feature is on', async () => {
    const { person, wid } = await referrer();
    const manager = await addMemberWithRole(person.accessToken, wid, 'workspace_manager');
    const accountant = await addMemberWithRole(person.accessToken, wid, 'accountant');
    for (const member of [manager, accountant]) {
      expect((await page(member, wid)).status).toBe(403);
      expect((await makeCode(member, wid)).status).toBe(403);
    }
    expect((await page(await newPerson(), wid)).status).toBe(404);

    env.storeFeatures.length = 0;
    expect((await page(person, wid)).status).toBe(404);
    expect((await makeCode(person, wid)).status).toBe(404);
  });
});

describe.each([
  ['as codes were first made', false],
  ['with REFERRAL_CODES_V2_ENABLED', true],
])('a store that joins with it, %s', (_name, v2) => {
  beforeEach(() => {
    env.billing.referralCodesV2.enabled = v2;
  });

  it('earns its owner 30% of every payment, waiting until a person pays it', async () => {
    const { person, wid, code } = await referrer();
    const friend = await joinedStore(code.toLowerCase());
    await joinedStore(code, 'Quiet Store');

    let body = (await page(person, wid)).body;
    expect(body.total).toBe(2);
    expect(body.stores.map((s) => s.name)).toEqual(['Quiet Store', 'Joined Store']);
    expect(body.stores[1]).toMatchObject({ id: friend.wid, earned: [] });
    expect(['trial', 'joined']).toContain(body.stores[1].state);

    await pay(friend.wid);
    await pay(friend.wid);
    body = (await page(person, wid)).body;
    expect(body.totals).toEqual([{ currency: 'USD', pending: 2 * SHARE, paid: 0 }]);
    // Its name, its state and what it earned: nothing of its plan or its charges.
    expect(body.stores[1]).toEqual({ id: friend.wid, name: 'Joined Store', joinedAt: expect.any(String), state: 'subscribed', earned: [{ currency: 'USD', amount: 2 * SHARE }] });

    // The code takes nothing off what the new store pays.
    const invoices = await db.BillingInvoice.findAll({ where: { workspaceId: friend.wid } });
    expect(invoices.map((i) => Number(i.amount))).toEqual([MONTHLY, MONTHLY]);

    // Paid by hand in the console, on the ledger an agent's is on.
    const admin = await makePlatformUser('admin');
    await addPlatformKeys(admin.userId, ['commissions.mark_paid', 'agents.view']);
    const [row] = await db.AgentCommission.findAll({ where: { agentId: person.userId } });
    const marked = await request(app).post(`/api/v1/admin/commissions/${row.id}/mark-paid`).set(admin.H).send({ note: 'InstaPay' });
    expect(marked.status).toBe(200);
    expect((await page(person, wid)).body.totals).toEqual([{ currency: 'USD', pending: SHARE, paid: SHARE }]);

    // Late with a renewal is not stopped yet; and one that stops keeps what it earned.
    await db.Subscription.update({ status: 'past_due' }, { where: { workspaceId: friend.wid } });
    expect((await page(person, wid)).body.stores[1].state).toBe('subscribed');
    await db.Subscription.update({ status: 'cancelled' }, { where: { workspaceId: friend.wid } });
    expect((await page(person, wid)).body.stores[1]).toMatchObject({ state: 'stopped', earned: [{ currency: 'USD', amount: 2 * SHARE }] });
  });

  it('is never a store of its own owner, by account, email or phone', async () => {
    const { person, code } = await referrer();
    const own = await openStore(person, { name: 'My Other Store', referralCode: code });
    expect(own.status).toBe(422);
    expect(own.body.error.code).toBe('REFERRAL_CODE_OWN');

    const user = await db.User.findByPk(person.userId);
    const twin = await newPerson();
    await db.User.update({ email: user.email.replace('@', '+2@') }, { where: { id: twin.userId } });
    expect((await openStore(twin, { referralCode: code })).body.error.code).toBe('REFERRAL_CODE_OWN');

    const samePhone = await newPerson();
    await db.User.update({ phone: '+201000000001' }, { where: { id: [samePhone.userId, person.userId] } });
    expect((await openStore(samePhone, { referralCode: code })).body.error.code).toBe('REFERRAL_CODE_OWN');
    // Refused before the store is made, as any code is.
    expect(await db.Workspace.count()).toBe(1);
  });

  it('is only one new to Zimos: two stores already here cannot share their subscriptions', async () => {
    const { code } = await referrer();
    const other = await referrer();
    const res = await openStore(other.person, { name: 'Another', referralCode: code });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('REFERRAL_CODE_NEW_MERCHANTS_ONLY');
  });

  it('cannot join while the feature is off, and one that joined before goes on earning', async () => {
    const { person, wid, code } = await referrer();
    const friend = await joinedStore(code);
    env.storeFeatures.length = 0;
    const late = await openStore(await newPerson(), { referralCode: code });
    expect(late.body.error.code).toBe('REFERRAL_CODE_INVALID');
    await pay(friend.wid);
    env.storeFeatures.push('merchant_referrals');
    expect((await page(person, wid)).body.totals).toEqual([{ currency: 'USD', pending: SHARE, paid: 0 }]);
  });
});

it('reads the stores page by page', async () => {
  const { person, wid, code } = await referrer();
  for (const name of ['One', 'Two', 'Three']) await joinedStore(code, name);
  const first = await page(person, wid, '?limit=2');
  expect(first.body.stores.map((s) => s.name)).toEqual(['Three', 'Two']);
  expect(first.body.total).toBe(3);
  expect((await page(person, wid, '?limit=2&offset=2')).body.stores.map((s) => s.name)).toEqual(['One']);
  expect((await page(person, wid, '?limit=0')).status).toBe(422);
});
