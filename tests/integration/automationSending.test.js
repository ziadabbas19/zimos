'use strict';

// Who an automation may still write to when its message is due: buyers get no
// cart reminder however their order was entered, and an answer of "stop" or a
// returned parcel ends the marketing part of a sequence.

const crypto = require('crypto');
const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const queue = require('../../src/core/queue');
const executor = require('../../src/modules/automations/automationExecutor');
const orderEmails = require('../../src/modules/notifications/orderEmailService');
const notify = require('../../src/modules/notifications/notify');
const whatsapp = require('../../src/modules/whatsapp/whatsappService');
const templates = require('../../src/modules/automations/automationTemplates');

const PHONE = '01066660001';
const address = { country: 'EG', city: 'Cairo', addressLine: '1 Recovery St' };
const ORIGINAL_FEATURES = [...env.storeFeatures];

let ctx;
let waiting; // the wake-ups a `wait` step queued, held here instead of run at once
let mails;
let texts;
let whatsapps;

beforeAll(() => env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES, 'pos', 'stock_locations'));
afterAll(() => env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES));
beforeEach(async () => {
  waiting = [];
  mails = [];
  texts = [];
  whatsapps = [];
  const add = queue.add;
  jest.spyOn(queue, 'add').mockImplementation(async (name, job, payload, options) => {
    if (job !== executor.RESUME_JOB) return add(name, job, payload, options);
    waiting.push({ payload });
    return { id: null, queued: true };
  });
  jest.spyOn(notify, 'email').mockImplementation(async (mail) => {
    if (mail.template === 'automation_message' || mail.template === 'order_email') mails.push(mail);
    return { status: 'sent' };
  });
  jest.spyOn(notify, 'sms').mockImplementation(async (sms) => {
    if (sms.template === 'automation_sms') texts.push(sms);
    return { status: 'sent' };
  });
  jest.spyOn(whatsapp, 'sendMessage').mockImplementation(async (_, message) => {
    whatsapps.push(message.template);
    return { id: crypto.randomUUID(), status: 'sent' };
  });
  ctx = await setupWorkspaceWithProduct({ stock: 50 });
});
afterEach(() => jest.restoreAllMocks());

const ws = () => ctx.workspace.id;
const owner = (method, path) => request(app)[method](`/api/v1/workspaces/${ws()}${path}`).set({ Authorization: `Bearer ${ctx.auth.accessToken}` });
const wakeUp = async () => {
  for (const job of waiting.splice(0)) await executor.resume(job);
};
const runs = (where = {}) => db.AutomationRun.findAll({ where: { workspaceId: ws(), ...where }, order: [['createdAt', 'ASC']] });

const wait = { type: 'wait', amount: 1, unit: 'days' };
const mail = (body = 'come back') => ({ type: 'email', subject: 'Hello', body });
const rule = (trigger, actions, conditions = {}) => db.AutomationRule.create({ workspaceId: ws(), name: trigger, trigger, conditions, actions, isActive: true });

async function leftCart(contact = { fullName: 'Mona Ali', phone: PHONE, email: 'mona@example.com' }) {
  const res = await request(app)
    .post(`/api/v1/store/${ws()}/checkout-sessions`)
    .send({ contact, items: [{ variantId: ctx.variant.id, quantity: 1 }], visitorId: `visitor-${crypto.randomUUID()}` });
  expect(res.status).toBe(200);
  return res.body.session.id;
}
const orderBody = (contact = { fullName: 'Mona Ali', phone: '+20 106 666 0001' }) => ({
  items: [{ variantId: ctx.variant.id, quantity: 1 }],
  contact,
  shippingAddress: address,
  paymentMethod: 'cod',
});
const byStaff = async (contact) => {
  const res = await owner('post', '/orders').set('Idempotency-Key', crypto.randomUUID()).send(orderBody(contact));
  expect(res.status).toBe(201);
  return res.body.order.id;
};
const byApi = async () => {
  const key = await owner('post', '/api-keys').send({ name: 'ERP', scopes: ['orders:write', 'orders:read'] });
  const res = await request(app)
    .post('/api/public/v1/orders')
    .set({ Authorization: `Bearer ${key.body.secret}`, 'Idempotency-Key': crypto.randomUUID() })
    .send(orderBody());
  expect(res.status).toBe(201);
  return res.body.order.id;
};
const atTheTill = async () => {
  const { locations } = (await owner('get', '/pos/locations')).body;
  const res = await owner('post', '/pos/sales')
    .set('Idempotency-Key', crypto.randomUUID())
    .send({ locationId: locations[0].id, items: [{ variantId: ctx.variant.id, quantity: 1 }], paymentMethod: 'cash', cashReceivedAmount: 10000000, customer: { fullName: 'Mona Ali', phone: PHONE } });
  expect(res.status).toBe(201);
  return res.body.sale.orderId;
};

describe('a cart reminder and the order that came after it', () => {
  it.each([
    ['typed by staff', () => byStaff()],
    ['made by an integration', byApi],
    ['rung up at the till', atTheTill],
  ])('stops once an order is %s for the same phone', async (_, buy) => {
    await rule('checkout.abandoned', [wait, mail()]);
    const sessionId = await leftCart();
    await executor.trigger(ws(), 'checkout.abandoned', { checkoutSessionId: sessionId });
    expect(waiting).toHaveLength(1);

    const orderId = await buy();
    const session = await db.CheckoutSession.findByPk(sessionId);
    expect(session).toMatchObject({ status: 'converted', convertedOrderId: orderId });
    // One order for the customer: the bookkeeping of the sale itself is not run twice.
    expect((await db.Customer.findOne({ where: { workspaceId: ws(), fullName: 'Mona Ali' } })).totalOrders).toBe(1);

    await wakeUp();
    expect(mails).toHaveLength(0);
  });

  it('stops on an order with the same email and another phone, and the store\'s own email with it', async () => {
    await rule('checkout.abandoned', [mail()]);
    await db.OrderEmailTemplate.create({ workspaceId: ws(), key: 'abandoned_cart', isEnabled: true });
    const sessionId = await leftCart();
    await byStaff({ fullName: 'Mona Ali', phone: '01277770002', email: 'Mona@Example.com' });
    expect((await db.CheckoutSession.findByPk(sessionId)).status).toBe('in_progress');

    await executor.trigger(ws(), 'checkout.abandoned', { checkoutSessionId: sessionId });
    expect(await orderEmails.handleEvent(ws(), 'checkout.abandoned', { checkoutSessionId: sessionId })).toEqual([]);
    expect(mails).toHaveLength(0);
    expect((await runs()).map((r) => r.detail)).toEqual(['stopped: the customer has ordered since']);
  });

  it('still goes when that order was cancelled, and for a cart left after an order', async () => {
    await rule('checkout.abandoned', [mail()]);
    const first = await leftCart();
    const orderId = await byStaff({ fullName: 'Mona Ali', phone: '01277770002', email: 'mona@example.com' });
    await owner('post', `/orders/${orderId}/cancel`).send({ reason: 'changed their mind' }).expect(200);
    await executor.trigger(ws(), 'checkout.abandoned', { checkoutSessionId: first });
    expect(mails).toHaveLength(1);

    await byStaff();
    const second = await leftCart();
    await executor.trigger(ws(), 'checkout.abandoned', { checkoutSessionId: second });
    expect(mails).toHaveLength(2);
  });
});

const deliver = async (orderId, changes = {}) => {
  await db.Order.update({ confirmationState: 'confirmed', fulfillmentState: 'fulfilled', ...changes }, { where: { id: orderId } });
  return executor.trigger(ws(), 'order.delivered', { orderId });
};

describe('a review request', () => {
  const ready = async () => {
    const template = templates.byKey('delivered_review');
    return db.AutomationRule.create({ workspaceId: ws(), name: 'Delivered', trigger: template.trigger, conditions: template.conditions, actions: template.steps, isActive: true });
  };

  it('at the end of the ready-made "delivered" sequence is not sent to someone who answered STOP', async () => {
    await ready();
    await deliver(await byStaff());
    expect(whatsapps.map((t) => t.name)).toEqual(['order_delivered']);

    await db.MarketingOptOut.create({ workspaceId: ws(), phoneNormalized: '201066660001', source: 'whatsapp', word: 'stop' });
    await wakeUp();
    expect(whatsapps.map((t) => t.name)).toEqual(['order_delivered']);
    expect((await runs({ status: 'skipped' })).map((r) => r.detail)).toEqual(['stopped: the customer replied STOP to marketing messages']);
  });

  it.each([
    ['returned', { fulfillmentState: 'returned' }],
    ['refunded', { financialState: 'refunded' }],
  ])('is not sent for an order %s in the meantime, and is sent for the others', async (_, change) => {
    await ready();
    const gone = await byStaff();
    await deliver(gone);
    await deliver(await byStaff({ fullName: 'Aya', phone: '01277770002' }));
    await db.Order.update(change, { where: { id: gone } });
    await wakeUp();
    expect(whatsapps.map((t) => t.name)).toEqual(['order_delivered', 'order_delivered', 'review_request']);
    expect(whatsapps[2].params[0]).toBe('Aya');
  });

  it('leaves the rest of the order\'s own sequence to go on', async () => {
    await rule('order.delivered', [mail('rate us {{review_link}}'), mail('your invoice')]);
    await db.MarketingOptOut.create({ workspaceId: ws(), phoneNormalized: '201066660001', source: 'whatsapp', word: 'stop' });
    await deliver(await byStaff({ fullName: 'Mona', phone: PHONE, email: 'mona@example.com' }));
    expect(mails.map((m) => m.data.body)).toEqual(['your invoice']);
  });

  it('is still sent once the cash of the order is recorded, and not after a refund', async () => {
    await rule('review.request', [mail('rate us')]);
    const paid = await byStaff({ fullName: 'Mona', phone: PHONE, email: 'mona@example.com' });
    const refunded = await byStaff({ fullName: 'Aya', phone: '01277770002', email: 'aya@example.com' });
    await deliver(paid);
    await deliver(refunded);
    expect(waiting).toHaveLength(2);
    await db.Order.update({ financialState: 'paid' }, { where: { id: paid } });
    await db.Order.update({ financialState: 'refunded' }, { where: { id: refunded } });
    await wakeUp();
    expect(mails.map((m) => m.recipient)).toEqual(['mona@example.com']);
  });
});

describe('what a message carries', () => {
  it('fills an empty value of a WhatsApp template, which Meta would refuse', async () => {
    await rule('order.shipped', [{ type: 'whatsapp_template', template: 'order_shipped', params: ['{{customer_name}}', '{{waybill_number}}'] }]);
    await executor.trigger(ws(), 'order.shipped', { orderId: await byStaff() });
    expect(whatsapps[0].params).toEqual(['Mona Ali', '—']);
  });

  const stop = (text) => request(app).post(`/api/v1/store/${ws()}/marketing/unsubscribe`).send({ token: new URL(text.match(/https?:\/\/\S+/)[0]).searchParams.get('t') });

  it('ends a marketing SMS with a link that stops them, and an order update without one', async () => {
    await rule('checkout.abandoned', [{ type: 'sms', body: 'Your cart is waiting' }]);
    await rule('order.shipped', [{ type: 'sms', body: 'On its way' }]);
    const sessionId = await leftCart();
    await executor.trigger(ws(), 'checkout.abandoned', { checkoutSessionId: sessionId });
    const { body } = texts[0].data;
    expect(body).toMatch(/^Your cart is waiting\nللإيقاف: https?:\/\//);
    expect(body).not.toContain('أرسل');

    expect((await stop(body)).status).toBe(200);
    expect(await db.MarketingOptOut.findOne({ where: { workspaceId: ws() } })).toMatchObject({ phoneNormalized: '201066660001', email: 'mona@example.com' });
    await executor.trigger(ws(), 'checkout.abandoned', { checkoutSessionId: sessionId });
    expect(texts).toHaveLength(1);

    await executor.trigger(ws(), 'order.shipped', { orderId: await byStaff() });
    expect(texts[1].data.body).toBe('On its way');
  });

  it('gives a marketing email its unsubscribe link, for a cart, an order and a lead', async () => {
    await rule('review.request', [mail('rate us')]);
    await rule('lead.created', [mail('welcome')]);
    await deliver(await byStaff({ fullName: 'Mona', phone: PHONE, email: 'mona@example.com' }));
    await wakeUp();
    const lead = await db.Customer.create({ workspaceId: ws(), fullName: 'Lead', phoneRaw: '01277770002', phoneNormalized: '201277770002', email: 'lead@example.com', source: 'form' });
    await executor.trigger(ws(), 'lead.created', { customerId: lead.id });
    expect(mails).toHaveLength(2);
    for (const [i, address] of ['mona@example.com', 'lead@example.com'].entries()) {
      expect((await stop(mails[i].data.unsubscribeUrl)).status).toBe(200);
      expect(await db.MarketingOptOut.count({ where: { workspaceId: ws(), email: address } })).toBe(1);
      const rendered = require('../../src/modules/notifications/emailTemplates').render('automation_message', mails[i].data);
      expect(rendered.html).toContain('إلغاء الاشتراك');
      expect(rendered.text).toContain(mails[i].data.unsubscribeUrl);
    }
    // A link altered to name somebody else, or used on another store, opens nothing.
    expect((await stop(mails[0].data.unsubscribeUrl.replace(/t=o./, (m) => `${m.slice(0, 3)}${m[3] === 'A' ? 'B' : 'A'}`))).status).toBe(404);
  });
});

describe('consent switched off by hand', () => {
  const canWriteTo = async () => !(await require('../../src/modules/automations/marketingGuard').refusal(ws(), PHONE, null));
  const customer = () => db.Customer.create({ workspaceId: ws(), fullName: 'Mona', phoneRaw: PHONE, phoneNormalized: '201066660001', email: 'mona@example.com', marketingConsent: true });
  const setConsent = (id, marketingConsent) => owner('patch', `/customers/${id}`).send({ marketingConsent }).expect(200);

  it('by staff stops the automations until staff switch it on again', async () => {
    const { id } = await customer();
    await setConsent(id, false);
    expect(await canWriteTo()).toBe(false);
    await setConsent(id, true);
    expect(await canWriteTo()).toBe(true);
  });

  it('a teammate\'s yes does not lift the STOP the customer sent', async () => {
    const { id } = await customer();
    await db.MarketingOptOut.create({ workspaceId: ws(), phoneNormalized: '201066660001', source: 'whatsapp', word: 'stop' });
    await setConsent(id, false);
    await setConsent(id, true);
    expect(await canWriteTo()).toBe(false);
  });

  it('by the shopper in their account stops them, and on again brings them back', async () => {
    const row = await customer();
    const { consentChanged } = require('../../src/modules/notifications/marketingUnsubscribe');
    await consentChanged(await row.update({ marketingConsent: false }), { by: 'account' });
    expect(await canWriteTo()).toBe(false);
    await consentChanged(await row.update({ marketingConsent: true }), { by: 'account' });
    expect(await canWriteTo()).toBe(true);
  });
});

describe('a provider that is down', () => {
  const down = { status: 'failed', error: 'timed out' };

  it('fails the job of an order email, so the queue sends it later; a refused address does not', async () => {
    const orderEmails = require('../../src/modules/notifications/orderEmailService');
    await owner('put', '/order-emails/order_confirmation').send({ isEnabled: true }).expect(200);
    const orderId = await byStaff({ fullName: 'Mona', phone: PHONE, email: 'mona@example.com' });
    const send = () => orderEmails.handleEvent(ws(), 'order.created', { orderId });
    notify.email.mockResolvedValue(down);
    await expect(send()).rejects.toThrow('could not be sent');
    notify.email.mockResolvedValue({ ...down, permanent: true });
    expect(await send()).toEqual([{ key: 'order_confirmation', status: 'failed' }]);
    notify.email.mockResolvedValue({ status: 'sent' });
    expect(await send()).toEqual([{ key: 'order_confirmation', status: 'sent' }]);
  });

  it('fails the job of a contact-form email too', async () => {
    const workspace = await db.Workspace.findByPk(ws());
    await workspace.update({ settings: { ...workspace.settings, account: { ...(workspace.settings || {}).account, contact_form_email: 'shop@example.com' } } });
    const submission = await db.FormSubmission.create({ workspaceId: ws(), formName: 'Contact', fullName: 'Mona', message: 'hi', data: {} });
    const send = () => require('../../src/modules/contacts/formEmail').send({ workspaceId: ws(), payload: { submissionId: submission.id } });
    notify.email.mockResolvedValue(down);
    await expect(send()).rejects.toThrow('could not be sent');
    notify.email.mockResolvedValue({ status: 'sent' });
    expect(await send()).toEqual({ emailed: 'shop@example.com' });
  });

  it('is told from a message the provider refused', async () => {
    notify.email.mockRestore();
    const env = require('../../src/config/env');
    const { emailProvider, brevo } = env.notifications;
    const realFetch = global.fetch;
    Object.assign(env.notifications, { emailProvider: 'brevo', brevo: { apiKey: 'k', fromAddress: 'a@example.com', fromName: 'Z' } });
    const send = () => notify.email({ recipient: 'mona@example.com', template: 'automation_message', data: { subject: 's', body: 'b' } });
    try {
      global.fetch = jest.fn(async () => ({ ok: false, status: 503, text: async () => 'down' }));
      expect((await send()).permanent).toBeUndefined();
      global.fetch = jest.fn(async () => ({ ok: false, status: 400, text: async () => 'bad address' }));
      expect(await send()).toMatchObject({ status: 'failed', permanent: true });
    } finally {
      global.fetch = realFetch;
      Object.assign(env.notifications, { emailProvider, brevo });
    }
  });
});

describe('a checkout the store refused', () => {
  const lost = async (lostReason) => {
    const sessionId = await leftCart();
    await db.CheckoutSession.update({ lostReason }, { where: { id: sessionId } });
    await executor.trigger(ws(), 'lost_order.created', { checkoutSessionId: sessionId });
  };

  it('is not asked to complete the order, while the rest of the rule still runs', async () => {
    await rule('lost_order.created', [mail('complete your order'), { type: 'add_tag', tag: 'lost' }]);
    await lost('limit_exceeded');
    expect(mails).toHaveLength(0);
    expect((await runs({ status: 'skipped' })).map((r) => r.detail)).toEqual(['skipped: the store refused this checkout (limit_exceeded)']);
    expect((await runs()).map((r) => r.stepType)).toEqual(['email', 'add_tag']);
    await lost('payment_failed');
    expect(mails).toHaveLength(1);
  });
});

describe('a worker that stops in the middle of a sequence', () => {
  const eventId = crypto.randomUUID();
  const HOUR = 3600e3;
  const age = (id, hours) =>
    db.sequelize.query('UPDATE automation_executions SET updated_at = :at, resume_at = CASE WHEN resume_at IS NULL THEN NULL ELSE CAST(:at AS timestamptz) END WHERE id = :id', {
      replacements: { id, at: new Date(Date.now() - hours * HOUR) },
    });
  const start = async (steps) => {
    await rule('order.shipped', steps, { stopOnStatusChange: false });
    const orderId = await byStaff({ fullName: 'Mona', phone: PHONE, email: 'mona@example.com' });
    const go = () => executor.trigger(ws(), 'order.shipped', { orderId }, eventId);
    await go();
    return { go, execution: await db.AutomationExecution.findOne({ where: { workspaceId: ws() } }) };
  };

  it('starts one sequence per event, however often the event is delivered', async () => {
    const { go, execution } = await start([mail('one'), wait, mail('two')]);
    const [again] = await go();
    expect(again.id).toBe(execution.id);
    expect(mails.map((m) => m.data.body)).toEqual(['one']);
    await wakeUp();
    await go();
    expect(mails.map((m) => m.data.body)).toEqual(['one', 'two']);
    expect(await db.AutomationExecution.count({ where: { workspaceId: ws() } })).toBe(1);
  });

  it('goes on from the next step, and does not repeat the one that was cut off', async () => {
    const { execution } = await start([mail('one'), mail('two'), mail('three')]);
    // Stopped while the second was being sent: passed, but with no line about it.
    await execution.update({ status: 'running', nextStepIndex: 2, finishedAt: null });
    await db.AutomationRun.destroy({ where: { executionId: execution.id, stepIndex: [1, 2] } });
    mails = [];

    await executor.resumeLost();
    expect(mails).toHaveLength(0); // written a moment ago: its worker may be alive
    await age(execution.id, 1);
    await executor.resumeLost();
    await executor.resumeLost();
    expect(mails.map((m) => m.data.body)).toEqual(['three']);
    expect((await runs({ stepIndex: 1 })).map((r) => [r.status, r.detail])).toEqual([['failed', expect.stringContaining('the server stopped during this step')]]);
    expect((await execution.reload()).status).toBe('completed');
  });

  it('wakes a sequence whose wake-up was never queued, once', async () => {
    const { execution } = await start([wait, mail('one'), wait, mail('two')]);
    const [late] = waiting.splice(0);
    await age(execution.id, 1);
    await executor.resumeLost();
    expect(mails.map((m) => m.data.body)).toEqual(['one']);
    // The first wake-up comes after all: the sequence is at its second wait by now.
    await executor.resume(late);
    expect(mails).toHaveLength(1);
    await wakeUp();
    expect(mails.map((m) => m.data.body)).toEqual(['one', 'two']);
  });

  it('leaves finished, old and earlier sequences alone', async () => {
    const { execution } = await start([mail('one')]);
    mails = [];
    await age(execution.id, 1);
    await executor.resumeLost();
    await execution.update({ status: 'running', nextStepIndex: 0 });
    await age(execution.id, 30);
    await executor.resumeLost();
    await execution.update({ eventId: null });
    await age(execution.id, 1);
    await executor.resumeLost();
    expect(mails).toHaveLength(0);
  });
});
