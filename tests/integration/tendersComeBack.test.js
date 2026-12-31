'use strict';

// A gift card, store credit and points on an order that is rejected or
// cancelled and then brought back: given back once, and from then on not paid
// on the order, so the courier collects them.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const giftCards = require('../../src/modules/giftCards/giftCardService');
const storeCredit = require('../../src/modules/storeCredit/storeCreditService');
const loyalty = require('../../src/modules/loyalty/loyaltyService');
const { codAmountFor } = require('../../src/modules/shipping/carrierShipmentService');

afterEach(() => {
  env.storeFeatures.length = 0;
});

const PRICE = 50000;
const PAID = 10000;

// How each tender pays part of an order, and what the customer has left of it.
const TENDERS = {
  gift_card: async (ctx, order) => {
    const { code, giftCard } = await giftCards.issue(ctx.ws, { amount: PAID, currency: order.currency, sendEmail: false });
    expect((await giftCards.redeemOnOrder(order, code)).applied).toBe(true);
    return async () => Number((await db.GiftCard.findByPk(giftCard.id)).balanceAmount);
  },
  store_credit: async (ctx, order) => {
    await db.Customer.update({ storeCreditAmount: PAID }, { where: { id: order.customerId } });
    expect((await storeCredit.spendOnOrder(order, order.customerId)).applied).toBe(true);
    return async () => Number((await db.Customer.findByPk(order.customerId)).storeCreditAmount);
  },
  loyalty: async (ctx, order) => {
    const ws = await db.Workspace.findByPk(ctx.ws);
    await ws.update({ settings: { ...ws.settings, loyalty: { enabled: true, earnPointsPerUnit: 1, pointValue: 10, minRedeemPoints: 10, maxRedeemPercent: 50, expiryDays: 365 } } });
    await db.Customer.update({ loyaltyPoints: PAID / 10 }, { where: { id: order.customerId } });
    expect((await loyalty.spendOnOrder(order, order.customerId, PAID / 10)).applied).toBe(true);
    return async () => Number((await db.Customer.findByPk(order.customerId)).loyaltyPoints) * 10;
  },
};

async function paidWith(tender) {
  env.storeFeatures.push('gift_cards', 'store_credit', 'loyalty');
  const { auth, workspace, variant } = await setupWorkspaceWithProduct({ price: PRICE });
  const ctx = { ws: workspace.id, H: { Authorization: `Bearer ${auth.accessToken}` } };
  const placed = await request(app)
    .post(`/api/v1/store/${ctx.ws}/checkout`)
    .set('Idempotency-Key', `tender-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({ item: { variantId: variant.id, quantity: 1 }, contact: { fullName: 'Tender Buyer', phone: '01055552222' }, shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '1 St' }, paymentMethod: 'cod' });
  expect(placed.status).toBe(201);
  const id = placed.body.order.id;
  ctx.left = await TENDERS[tender](ctx, await db.Order.findByPk(id));
  ctx.api = (method, path) => request(app)[method](`/api/v1/workspaces/${ctx.ws}${path}`).set(ctx.H);
  ctx.id = id;
  ctx.order = () => db.Order.findByPk(id);
  ctx.outcome = async (outcome) => {
    const task = await db.ConfirmationTask.findOne({ where: { orderId: id }, order: [['createdAt', 'DESC']] });
    if (task.status !== 'done') {
      await ctx.api('post', `/confirmation-tasks/${task.id}/claim`).send({});
      return ctx.api('post', `/confirmation-tasks/${task.id}/outcome`).send(outcome === 'rejected' ? { outcome, rejectionReason: 'by mistake' } : { outcome });
    }
    return ctx.api('post', `/confirmation-tasks/${task.id}/correction`).send({ outcome, reason: 'put right' });
  };
  expect(Number((await ctx.order()).amountPaid)).toBe(PAID);
  expect(await ctx.left()).toBe(0);
  return ctx;
}

const money = (o) => ({ paid: Number(o.amountPaid), refunded: Number(o.amountRefunded), state: o.financialState, collect: codAmountFor(o) });

describe.each(Object.keys(TENDERS))('%s on an order that comes back', (tender) => {
  it('rejected by mistake, then confirmed: the courier collects all of it', async () => {
    const ctx = await paidWith(tender);
    expect((await ctx.outcome('rejected')).status).toBe(200);
    expect(await ctx.left()).toBe(PAID);

    expect((await ctx.outcome('confirmed')).body.error).toBeUndefined();
    const order = await ctx.order();
    expect(money(order)).toEqual({ paid: 0, refunded: 0, state: 'pending', collect: Number(order.totalAmount) });
    expect(await ctx.left()).toBe(PAID);
  });

  it('confirmed, then corrected to rejected: given back, once, and collected when confirmed again', async () => {
    const ctx = await paidWith(tender);
    expect((await ctx.outcome('confirmed')).body.error).toBeUndefined();
    expect(await ctx.left()).toBe(0);
    for (let i = 0; i < 2; i += 1) {
      expect((await ctx.outcome('rejected')).status).toBe(200);
      expect(await ctx.left()).toBe(PAID);
      expect((await ctx.outcome('confirmed')).body.error).toBeUndefined();
      expect(await ctx.left()).toBe(PAID);
      const order = await ctx.order();
      expect(money(order)).toEqual({ paid: 0, refunded: 0, state: 'pending', collect: Number(order.totalAmount) });
    }
  });

  it('cancelled and reopened, twice: given back once and taken off once', async () => {
    const ctx = await paidWith(tender);
    for (let i = 0; i < 2; i += 1) {
      expect((await ctx.api('post', `/orders/${ctx.id}/cancel`).send({ reason: 'mistake' })).status).toBe(200);
      expect(await ctx.left()).toBe(PAID);
      expect((await ctx.api('patch', `/orders/${ctx.id}/status`).send({ status: 'pending_confirmation' })).status).toBe(200);
      const order = await ctx.order();
      expect(money(order)).toEqual({ paid: 0, refunded: 0, state: 'pending', collect: Number(order.totalAmount) });
    }
    expect(await ctx.left()).toBe(PAID);
  });
});

describe('a tender the merchant refunded part of', () => {
  it('stays refunded when the order comes back', async () => {
    const ctx = await paidWith('gift_card');
    const payment = await db.Payment.findOne({ where: { orderId: ctx.id, providerCode: 'gift_card' } });
    await ctx.api('post', `/orders/${ctx.id}/refunds`).send({ amount: 3000, reason: 'a scratch', paymentId: payment.id }).expect(201);
    await ctx.api('post', `/orders/${ctx.id}/cancel`).send({ reason: 'mistake' }).expect(200);
    expect(await ctx.left()).toBe(PAID);
    await ctx.api('patch', `/orders/${ctx.id}/status`).send({ status: 'pending_confirmation' }).expect(200);
    const order = await ctx.order();
    expect(money(order)).toEqual({ paid: 3000, refunded: 3000, state: 'partially_refunded', collect: Number(order.totalAmount) - 3000 });
    await ctx.api('post', `/orders/${ctx.id}/cancel`).send({ reason: 'after all' }).expect(200);
    expect(await ctx.left()).toBe(PAID);
  });
});
