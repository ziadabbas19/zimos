'use strict';

// From when a subscription charge starts, and what paying it buys
// (billing/subscriptionChargeService, the rule at the top of the file): one
// full period, from the end of the time the store already holds, or from now.

const sharp = require('sharp');
const { app, request, setupWorkspaceWithProduct, makePlatformUser } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const charges = require('../../src/modules/billing/subscriptionChargeService');
const specialTerms = require('../../src/modules/billing/specialTermsService');
const switches = require('../../src/modules/billing/planSwitchService');
const { accessFor } = require('../../src/modules/workspaces/workspaceAccessService');
const { addMonths } = require('../../src/modules/billing/planPricing');

const DAY = 24 * 60 * 60 * 1000;
const BASIC = 30000;
const PRO = 60000;
const ORIGINAL_MODE = env.billing.restrictions;

let basic;
let pro;
let admin;

beforeEach(async () => {
  env.billing.restrictions = 'enforce';
  basic = await db.Plan.create({ key: 'basic', name: 'Basic', monthlyPriceAmount: BASIC, yearlyPriceAmount: BASIC * 10, currency: 'EGP', isPublic: true, isActive: true });
  pro = await db.Plan.create({ key: 'pro', name: 'Pro', monthlyPriceAmount: PRO, yearlyPriceAmount: PRO * 10, currency: 'EGP', isPublic: true, isActive: true });
  await db.PaymentMethod.create({ kind: 'manual', code: 'instapay', labelAr: 'إنستا باي', labelEn: 'InstaPay', sortOrder: 10, enabled: true, accountNumber: 'zimos@instapay' });
  admin = await makePlatformUser('creator');
});

afterEach(() => {
  env.billing.restrictions = ORIGINAL_MODE;
  env.billing.planSwitch.enabled = false;
});

/** A store whose paid period (one month, or one year) ends in `daysLeft` days. */
async function paidStore({ daysLeft = 20, cycle = 'monthly' } = {}) {
  const setup = await setupWorkspaceWithProduct({ stock: 1 });
  const wid = setup.workspace.id;
  const end = new Date(Date.now() + daysLeft * DAY);
  const start = addMonths(end, cycle === 'yearly' ? -12 : -1);
  await db.Subscription.update(
    { planId: basic.id, status: 'active', billingCycle: cycle, currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt: null },
    { where: { workspaceId: wid } }
  );
  const sub = await subOf(wid);
  const amount = cycle === 'yearly' ? BASIC * 10 : BASIC;
  await db.BillingInvoice.create({
    workspaceId: wid, subscriptionId: sub.id, amount, amountPaid: amount, currency: 'EGP', status: 'paid', paymentSource: 'manual', paidAt: start, periodStart: start, periodEnd: end,
  });
  return { wid, H: { Authorization: `Bearer ${setup.auth.accessToken}` }, end };
}

const subOf = (wid) => db.Subscription.findOne({ where: { workspaceId: wid } });
const pay = (id, amountReceived) => request(app).post(`/api/v1/admin/charges/${id}/record-payment`).set(admin.H).send({ amountReceived });
const adminAction = (wid, action, body) => request(app).post(`/api/v1/admin/workspaces/${wid}/subscription/${action}`).set(admin.H).send(body);
const near = (date, expected) => expect(Math.abs(new Date(date).getTime() - new Date(expected).getTime())).toBeLessThan(60 * 1000);
const same = (date, expected) => expect(new Date(date).toISOString()).toBe(new Date(expected).toISOString());

/** Everything the store has, `days` earlier: the days pass. */
async function daysPass(wid, days) {
  const bind = { bind: { wid, days } };
  await db.sequelize.query(
    `UPDATE subscriptions SET current_period_start = current_period_start - $days * interval '1 day', current_period_end = current_period_end - $days * interval '1 day' WHERE workspace_id = $wid`,
    bind
  );
  await db.sequelize.query(
    `UPDATE billing_invoices SET period_start = period_start - $days * interval '1 day', period_end = period_end - $days * interval '1 day' WHERE workspace_id = $wid`,
    bind
  );
  await db.sequelize.query(`UPDATE plan_switches SET effective_at = effective_at - $days * interval '1 day' WHERE workspace_id = $wid`, bind);
}

describe('a charge paid late', () => {
  it('buys a full month from the payment, and the store opens', async () => {
    const s = await paidStore({ daysLeft: 0 });
    const { invoice } = await charges.createCharge(s.wid);
    await daysPass(s.wid, 35);
    expect((await accessFor(s.wid)).restricted).toBe(true);

    expect((await pay(invoice.id, BASIC)).status).toBe(200);
    const sub = await subOf(s.wid);
    near(sub.currentPeriodStart, new Date());
    near(sub.currentPeriodEnd, addMonths(new Date(), 1));
    expect((await accessFor(s.wid)).restricted).toBe(false);
    // The charge says the period it bought.
    await invoice.reload();
    same(invoice.periodStart, sub.currentPeriodStart);
    same(invoice.periodEnd, sub.currentPeriodEnd);
  });

  it('a yearly one buys a full year, whatever the subscription says by then', async () => {
    const s = await paidStore({ daysLeft: 0, cycle: 'yearly' });
    const { invoice } = await charges.createCharge(s.wid);
    await db.Subscription.update({ billingCycle: 'monthly' }, { where: { workspaceId: s.wid } });
    await daysPass(s.wid, 60);
    await pay(invoice.id, BASIC * 10);
    near((await subOf(s.wid)).currentPeriodEnd, addMonths(new Date(), 12));
  });

  it('an upgrade that waited for the period’s end, its renewal paid three weeks later, gives a full month of the new plan', async () => {
    env.billing.planSwitch.enabled = true;
    const s = await paidStore({ daysLeft: 5 });
    const started = await request(app).post(`/api/v1/workspaces/${s.wid}/billing/plan-switch`).set(s.H).send({ planId: pro.id, timing: 'period_end' });
    expect(started.status).toBe(201);
    await daysPass(s.wid, 5);
    expect(await switches.runDue()).toMatchObject({ applied: 1 });
    const renewal = await db.BillingInvoice.findOne({ where: { workspaceId: s.wid, status: 'pending' } });
    await daysPass(s.wid, 20);
    await pay(renewal.id, PRO);
    const sub = await subOf(s.wid);
    expect(sub.planId).toBe(pro.id);
    near(sub.currentPeriodEnd, addMonths(new Date(), 1));
  });
});

describe('a charge paid early', () => {
  it('continues from the period’s end, and so does the next one', async () => {
    const s = await paidStore({ daysLeft: 12 });
    let from = s.end;
    for (let i = 0; i < 2; i += 1) {
      const { invoice } = await charges.createCharge(s.wid);
      same(invoice.periodStart, from);
      await pay(invoice.id, BASIC);
      from = addMonths(from, 1);
      same((await subOf(s.wid)).currentPeriodEnd, from);
    }
  });

  it('written before free months and paid after them, it starts when they end', async () => {
    const s = await paidStore({ daysLeft: 3 });
    const { invoice } = await charges.createCharge(s.wid);
    await specialTerms.grant(s.wid, { kind: 'free_months', months: 2, note: 'Promo' }, { user: { id: admin.userId }, headers: {} });
    await pay(invoice.id, BASIC);
    same((await subOf(s.wid)).currentPeriodEnd, addMonths(addMonths(s.end, 2), 1));
  });
});

describe('a yearly plan replaced by a monthly one', () => {
  it('each monthly payment then buys one month', async () => {
    env.billing.planSwitch.enabled = true;
    const s = await paidStore({ daysLeft: 300, cycle: 'yearly' });
    const started = await request(app).post(`/api/v1/workspaces/${s.wid}/billing/plan-switch`).set(s.H).send({ planId: pro.id, billingCycle: 'monthly', timing: 'now' });
    expect(started.status).toBe(201);
    await pay(started.body.invoice.id, PRO);
    let end = (await subOf(s.wid)).currentPeriodEnd;
    near(end, addMonths(new Date(), 1));

    for (let i = 0; i < 2; i += 1) {
      const { invoice } = await charges.createCharge(s.wid);
      same(invoice.periodStart, end);
      await pay(invoice.id, PRO);
      end = addMonths(end, 1);
      same((await subOf(s.wid)).currentPeriodEnd, end);
    }
  });

  it('free months after it start at the new period’s end, and the next charge after them', async () => {
    env.billing.planSwitch.enabled = true;
    const s = await paidStore({ daysLeft: 300, cycle: 'yearly' });
    const started = await request(app).post(`/api/v1/workspaces/${s.wid}/billing/plan-switch`).set(s.H).send({ planId: pro.id, billingCycle: 'monthly', timing: 'now' });
    await pay(started.body.invoice.id, PRO);
    const { currentPeriodEnd } = await subOf(s.wid);
    const { term } = await specialTerms.grant(s.wid, { kind: 'free_months', months: 2, note: 'Promo' }, { user: { id: admin.userId }, headers: {} });
    same(term.startsAt, currentPeriodEnd);
    same((await charges.createCharge(s.wid)).invoice.periodStart, addMonths(currentPeriodEnd, 2));
  });

  it('ended in the console instead: the next payment starts now', async () => {
    const s = await paidStore({ daysLeft: 300, cycle: 'yearly' });
    await db.Subscription.update({ billingCycle: 'monthly' }, { where: { workspaceId: s.wid } });
    expect((await adminAction(s.wid, 'end', { note: 'Ended' })).status).toBeLessThan(300);
    const { invoice } = await charges.createCharge(s.wid);
    await pay(invoice.id, BASIC);
    near((await subOf(s.wid)).currentPeriodEnd, addMonths(new Date(), 1));
  });
});

describe('time given in the console', () => {
  it('extended, then paid: the month is added after it, also on a charge written before', async () => {
    const s = await paidStore({ daysLeft: 2 });
    const { invoice } = await charges.createCharge(s.wid);
    expect((await adminAction(s.wid, 'extend', { duration: { months: 2 }, note: 'Sorry' })).status).toBeLessThan(300);
    const extended = (await subOf(s.wid)).currentPeriodEnd;
    same(extended, addMonths(s.end, 2));
    await pay(invoice.id, BASIC);
    same((await subOf(s.wid)).currentPeriodEnd, addMonths(extended, 1));
    same((await charges.createCharge(s.wid)).invoice.periodStart, addMonths(extended, 1));
  });
});

describe('a charge that comes to nothing', () => {
  /** A store on trial of Basic with a code that takes the whole price. */
  async function withFreeCode() {
    const s = await paidStore();
    await db.BillingInvoice.destroy({ where: { workspaceId: s.wid } });
    const code = await db.ReferralCode.create({ code: 'ALLOFF', active: true, approvalStatus: 'approved', discountType: 'percentage', discountValue: 10000, createdByUserId: admin.userId });
    await db.Subscription.update({ status: 'trialing', trialEndsAt: s.end, referralCodeId: code.id, referralCodeAttachedAt: new Date() }, { where: { workspaceId: s.wid } });
    return s;
  }
  const press = (s) => request(app).post(`/api/v1/workspaces/${s.wid}/billing/payments`).set(s.H).send({ lang: 'ar' });

  it('is paid by pressing Pay, with no gateway, and the month starts', async () => {
    const s = await withFreeCode();
    const res = await press(s);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ payment: null, reused: false, invoice: { status: 'paid', amountDue: 0, amountPaid: 0, grossAmount: BASIC, discountAmount: BASIC } });
    const sub = await subOf(s.wid);
    expect(sub.status).toBe('active');
    near(sub.currentPeriodEnd, addMonths(new Date(), 1));
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid, status: 'pending' } })).toBe(0);
    expect(await db.AuditLog.count({ where: { workspaceId: s.wid, action: 'billing_invoice.nothing_due' } })).toBe(1);
  });

  it('one left waiting from before is settled the same way', async () => {
    const s = await withFreeCode();
    const sub = await subOf(s.wid);
    const old = await db.BillingInvoice.create({
      workspaceId: s.wid, subscriptionId: sub.id, grossAmount: BASIC, discountAmount: BASIC, amount: 0, currency: 'EGP', status: 'pending',
      referralCodeId: sub.referralCodeId, periodStart: new Date(Date.now() - 40 * DAY), periodEnd: new Date(Date.now() - 10 * DAY),
    });
    expect((await press(s)).body.invoice).toMatchObject({ id: old.id, status: 'paid' });
    near((await subOf(s.wid)).currentPeriodEnd, addMonths(new Date(), 1));
  });

  it('a second press adds nothing and leaves no charge behind', async () => {
    const s = await withFreeCode();
    expect((await press(s)).status).toBe(200);
    const end = (await subOf(s.wid)).currentPeriodEnd;
    for (let i = 0; i < 2; i += 1) {
      const again = await press(s);
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('NOTHING_TO_PAY');
    }
    same((await subOf(s.wid)).currentPeriodEnd, end);
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid } })).toBe(1);
  });

  it('two presses at the same moment give one period', async () => {
    const s = await withFreeCode();
    // Both have read "nothing pending, nothing due" and wait for the subscription's row together.
    const transaction = await db.sequelize.transaction();
    await db.Subscription.findOne({ where: { workspaceId: s.wid }, transaction, lock: transaction.LOCK.UPDATE });
    const presses = [press(s).then((res) => res), press(s).then((res) => res)];
    await new Promise((resolve) => setTimeout(resolve, 600));
    await transaction.commit();
    const answers = await Promise.all(presses);

    expect(answers.map((res) => res.status)).toContain(200);
    for (const res of answers) if (res.status !== 200) expect(res.body.error.code).toBe('NOTHING_TO_PAY');
    near((await subOf(s.wid)).currentPeriodEnd, addMonths(new Date(), 1));
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid } })).toBe(1);
  });

  it('a press that saw nothing due just before another one was settled gives nothing more', async () => {
    const s = await withFreeCode();
    const end = addMonths(new Date(), 1);
    // The other press holds the subscription; this one has its quote and waits. Then the other one's month is saved.
    const transaction = await db.sequelize.transaction();
    const sub = await db.Subscription.findOne({ where: { workspaceId: s.wid }, transaction, lock: transaction.LOCK.UPDATE });
    const late = press(s).then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await sub.update({ status: 'active', currentPeriodStart: new Date(), currentPeriodEnd: end }, { transaction });
    await transaction.commit();

    const res = await late;
    expect([res.status, res.body.error && res.body.error.code]).toEqual([409, 'NOTHING_TO_PAY']);
    same((await subOf(s.wid)).currentPeriodEnd, end);
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid } })).toBe(0);
  });

  it('the next one can be taken from when the dashboard says the period is about to end, once', async () => {
    const s = await withFreeCode();
    await press(s);
    const endsIn = (days) => db.Subscription.update({ currentPeriodEnd: new Date(Date.now() + days * DAY) }, { where: { workspaceId: s.wid } });
    await endsIn(4);
    expect((await press(s)).status).toBe(409);
    await endsIn(2);
    expect((await press(s)).status).toBe(200);
    near((await subOf(s.wid)).currentPeriodEnd, addMonths(new Date(Date.now() + 2 * DAY), 1));
    expect((await press(s)).status).toBe(409);
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid, status: 'paid' } })).toBe(2);
  });

  it("a transfer's proof can't take it, before the first press or after it", async () => {
    const s = await withFreeCode();
    const image = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#336699' } }).png().toBuffer();
    const send = () =>
      request(app)
        .post(`/api/v1/workspaces/${s.wid}/billing/invoices/next/payment-proofs`)
        .set(s.H)
        .field('methodCode', 'instapay')
        .field('senderPhone', '01012345678')
        .attach('file', image, { filename: 'proof.png', contentType: 'image/png' });
    const before = await send();
    expect([before.status, before.body.error.code]).toEqual([409, 'NOTHING_TO_PAY']);
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid } })).toBe(0);
    await press(s);
    const { currentPeriodEnd } = await subOf(s.wid);
    const after = await send();
    expect([after.status, after.body.error.code]).toEqual([409, 'NOTHING_TO_PAY']);
    same((await subOf(s.wid)).currentPeriodEnd, currentPeriodEnd);
    expect(await db.BillingInvoice.count({ where: { workspaceId: s.wid } })).toBe(1);
  });
});

describe('what stays as it was', () => {
  it('a payment reversed and recorded again buys nothing twice', async () => {
    const s = await paidStore({ daysLeft: 5 });
    const { invoice } = await charges.createCharge(s.wid);
    await pay(invoice.id, BASIC);
    const end = (await subOf(s.wid)).currentPeriodEnd;
    await request(app).post(`/api/v1/admin/charges/${invoice.id}/reverse-payment`).set(admin.H).send({ reason: 'Wrong store' });
    same((await subOf(s.wid)).currentPeriodEnd, end);
    await pay(invoice.id, BASIC);
    same((await subOf(s.wid)).currentPeriodEnd, end);
  });

  it('a reversed charge then voided is billed again for the same period', async () => {
    env.billing.planSwitch.enabled = true;
    const s = await paidStore({ daysLeft: 5 });
    const { invoice } = await charges.createCharge(s.wid);
    await pay(invoice.id, BASIC);
    await request(app).post(`/api/v1/admin/charges/${invoice.id}/reverse-payment`).set(admin.H).send({ reason: 'Bounced' });
    expect((await request(app).post(`/api/v1/admin/charges/${invoice.id}/void`).set(admin.H).send({ reason: 'Bounced' })).status).toBe(200);
    same((await charges.createCharge(s.wid)).invoice.periodStart, s.end);
  });

  it('the open-ended period of a free plan is not time held: the charge starts now', async () => {
    const s = await paidStore({ daysLeft: 0 });
    const far = new Date();
    far.setUTCFullYear(far.getUTCFullYear() + 100);
    await db.Subscription.update({ currentPeriodStart: new Date(), currentPeriodEnd: far }, { where: { workspaceId: s.wid } });
    const { invoice } = await charges.createCharge(s.wid);
    near(invoice.periodStart, new Date());
    await pay(invoice.id, BASIC);
    same((await subOf(s.wid)).currentPeriodEnd, far);
  });
});
