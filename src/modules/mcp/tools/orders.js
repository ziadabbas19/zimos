'use strict';

const Joi = require('joi');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { NotFoundError } = require('../../../core/errors/AppError');
const orders = require('../../orders/orderService');
const { STAGES } = require('../../orders/orderStage');
const lostOrders = require('../../checkoutSessions/lostOrderService');
const { major, moneyIn, day } = require('./shared');
const { range, windowOf } = require('./period');

/** Orders and lost orders for the assistant, without who placed them. */

/** Orders without who placed them: no name, phone, address or note leaves for an assistant. */
async function listOrders({ workspaceId, args }) {
  const window = args.from || args.to ? await windowOf(workspaceId, args) : null;
  const { orders: rows, nextCursor } = await orders.listOrders(workspaceId, {
    limit: args.limit,
    cursor: args.cursor,
    ...(args.stage ? { stage: args.stage } : {}),
    // The list takes the store's whole days and counts the last one in (orderService.applySearchAndDates).
    ...(window ? { from: window.from, to: new Date(window.to.getTime() - 1) } : {}),
  });
  return {
    orders: rows.map((o) => ({
      orderNumber: o.orderNumber,
      stage: o.stage,
      placedAt: o.createdAt,
      paymentMethod: o.paymentMethod,
      governorate: (o.shippingAddressSnapshot && (o.shippingAddressSnapshot.governorate || o.shippingAddressSnapshot.city)) || null,
      currency: o.currency,
      total: major(o.totalAmount),
      items: (o.items || []).map((i) => ({ name: i.productNameSnapshot, options: i.variantOptionsSnapshot || null, quantity: i.quantity, total: major(i.lineTotalAmount) })),
    })),
    nextCursor,
  };
}

/** The order with this number, whichever way it was typed: "#1024", "1024", "ZM-1024". */
async function findOrder({ workspaceId, args }) {
  const asked = args.orderNumber.replace(/^#/, '').trim();
  const { orders: found } = await orders.listOrders(workspaceId, { q: asked, limit: 10 });
  const same = (o) => o.orderNumber.toLowerCase() === asked.toLowerCase();
  const near = found.filter((o) => o.orderNumber.toLowerCase().includes(asked.toLowerCase()));
  const hit = near.find(same) || (near.length === 1 ? near[0] : null);
  if (!hit) {
    if (near.length > 1) return { several: near.map((o) => o.orderNumber) };
    throw new NotFoundError('Order');
  }
  const o = await orders.getOrder(workspaceId, hit.id);
  return {
    orderId: o.id,
    orderNumber: o.orderNumber,
    stage: o.stage,
    mayMoveTo: o.nextStages,
    placedAt: o.createdAt,
    currency: o.currency,
    subtotal: major(o.subtotalAmount),
    discount: major(o.discountAmount),
    shipping: major(o.shippingAmount),
    total: major(o.totalAmount),
    paymentMethod: o.paymentMethod,
    confirmationState: o.confirmationState,
    financialState: o.financialState,
    fulfillmentState: o.fulfillmentState,
    items: (o.items || []).map((i) => ({ name: i.productNameSnapshot, options: i.variantOptionsSnapshot || null, quantity: i.quantity, total: major(i.lineTotalAmount) })),
    payments: (o.payments || []).map((p) => ({ provider: p.provider, status: p.status, amount: major(p.amount), at: p.createdAt })),
    refunds: (o.refunds || []).map((r) => ({ status: r.status, amount: major(r.amount), at: r.createdAt })),
    shipments: (o.shipments || []).map((s) => ({ courier: s.carrierCode, waybill: s.waybillNumber, status: s.status, shippedAt: s.shippedAt, deliveredAt: s.deliveredAt })),
  };
}

async function countOrders({ workspaceId }) {
  const { stages, total, risk } = await orders.orderPipeline(workspaceId, {});
  return { total, stages, risk };
}

/** Checkouts that did not become an order: how many, why, and what was in the latest ones. */
async function getLostOrders({ workspaceId, args }) {
  const window = await windowOf(workspaceId, args);
  // Both queries include the end of the range.
  const period = { from: window.from, to: new Date(window.to.getTime() - 1) };
  const [totals, { sessions }] = await Promise.all([lostOrders.stats(workspaceId, period), lostOrders.list(workspaceId, { ...period, limit: args.limit })]);
  return {
    ...moneyIn(totals, ['recoveredAmount']),
    latest: sessions.map((s) => ({
      reason: s.lostReason,
      followUp: s.recoveryStatus,
      lastSeenAt: s.lastActivityAt,
      governorate: (s.shippingAddress && (s.shippingAddress.governorate || s.shippingAddress.city)) || null,
      currency: s.currency,
      subtotal: major(s.subtotalAmount),
      items: (s.items || []).map((i) => ({ name: i.productName, options: i.options || null, quantity: i.quantity })),
    })),
  };
}

module.exports = [
  {
    name: 'list_orders',
    title: 'List orders',
    description: 'The store\'s orders, newest first: number, stage, items, total and governorate. Customers\' names, phones and addresses are never included: the dashboard has them.',
    scope: 'orders:read',
    permission: PERMISSIONS.ORDERS_VIEW,
    readOnly: true,
    input: Joi.object({
      ...range,
      from: day().description('Orders placed from this day'),
      stage: Joi.string().valid(...STAGES),
      limit: Joi.number().integer().min(1).max(50).default(20),
      cursor: Joi.string().uuid().description('nextCursor of the page before'),
    }),
    run: listOrders,
  },
  {
    name: 'find_order',
    title: 'Read an order',
    description: 'One order by its number: its stage, items, amounts, payments, refunds and shipments, and the stages it may move to. Its orderId makes the link /orders/<orderId>.',
    scope: 'orders:read',
    permission: PERMISSIONS.ORDERS_VIEW,
    readOnly: true,
    input: Joi.object({ orderNumber: Joi.string().trim().min(1).max(60).required() }),
    run: findOrder,
  },
  {
    name: 'count_orders',
    title: 'Count the orders',
    description: 'How many orders sit in each stage right now, over all time: what waits for confirmation, what is ready to ship, what is with the courier.',
    scope: 'orders:read',
    permission: PERMISSIONS.ORDERS_VIEW,
    readOnly: true,
    input: Joi.object({}),
    run: countOrders,
  },
  {
    name: 'get_lost_orders',
    title: 'Read the lost orders',
    description: 'Checkouts that did not become an order in a period: how many, why, how many per 100 visits, how many were recovered and for how much, and the items in the latest ones. Customers\' names and phones are never included: the dashboard has them.',
    scope: 'orders:read',
    permission: PERMISSIONS.ORDERS_VIEW,
    readOnly: true,
    input: Joi.object({ ...range, limit: Joi.number().integer().min(1).max(50).default(20) }),
    run: getLostOrders,
  },
];
