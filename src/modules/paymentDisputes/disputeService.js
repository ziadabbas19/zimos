'use strict';

const { Op } = require('sequelize');
const db = require('../../db/models');
const { NotFoundError, ConflictError, AppError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const gateways = require('../payments/gateways');

/**
 * Payment disputes (chargebacks): a shopper's bank taking an online payment
 * back while it asks the merchant why. The gateway runs the case in its own
 * dashboard; here the merchant records it, keeps its deadline in sight and
 * notes how it ended, so the money it took is counted (analytics/board).
 *
 * None of our gateways (Paymob, Kashier, Fawaterak) sends a dispute in its
 * webhooks, so nothing here is written by a webhook: a member records each one.
 *
 * Lost or accepted: the money stays taken. Won: it comes back. The order's
 * own payment state is left as it is: the dispute is the record of the money,
 * and a refund is still a refund.
 */

const REASONS = Object.freeze(['fraudulent', 'not_received', 'not_as_described', 'duplicate', 'other']);
const OPEN = Object.freeze(['needs_response', 'under_review']);
const CLOSED = Object.freeze(['won', 'lost', 'accepted']);
const STATUSES = Object.freeze([...OPEN, ...CLOSED]);

// A payment that took money: only one of those can be disputed.
const PAID = ['captured', 'refunded', 'partially_refunded'];
const MAX_PAGE = 100;

const isClosed = (status) => CLOSED.includes(status);

function view(d) {
  return {
    id: d.id,
    orderId: d.orderId,
    orderNumber: d.order ? d.order.orderNumber : null,
    paymentId: d.paymentId,
    providerCode: d.providerCode,
    amount: Number(d.amount),
    currency: d.currency,
    reason: d.reason,
    status: d.status,
    openedAt: d.openedAt,
    respondBy: d.respondBy,
    closedAt: d.closedAt,
    note: d.note,
    recordedBy: d.recordedBy ? { id: d.recordedBy.id, name: d.recordedBy.fullName } : null,
    statusHistory: d.statusHistory || [],
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

const INCLUDE = [
  { model: db.Order, as: 'order', attributes: ['id', 'orderNumber'] },
  { model: db.User, as: 'recordedBy', attributes: ['id', 'fullName'] },
];

async function findOne(workspaceId, disputeId, options = {}) {
  const dispute = await db.PaymentDispute.findOne({ where: { id: disputeId, workspaceId }, include: INCLUDE, ...options });
  if (!dispute) throw new NotFoundError('Dispute');
  return dispute;
}

/**
 * Newest opened first, a page at a time (`before`: the last openedAt seen).
 * `status` is one status or `open` (needs a response or under review);
 * `from` / `to` bound the day it was opened.
 */
async function list(workspaceId, { status, from, to, orderId, before, limit = 50 } = {}) {
  const where = { workspaceId };
  if (status === 'open') where.status = OPEN;
  else if (status) where.status = status;
  if (orderId) where.orderId = orderId;
  const opened = {};
  if (from) opened[Op.gte] = new Date(from);
  if (to) opened[Op.lt] = new Date(to);
  if (before) opened[Op.lt] = to && new Date(to) < new Date(before) ? new Date(to) : new Date(before);
  if (Object.getOwnPropertySymbols(opened).length) where.openedAt = opened;
  const size = Math.min(Number(limit) || 50, MAX_PAGE);
  const rows = await db.PaymentDispute.findAll({ where, include: INCLUDE, order: [['openedAt', 'DESC'], ['id', 'DESC']], limit: size + 1 });
  const page = rows.slice(0, size);
  return { disputes: page.map(view), nextBefore: rows.length > size ? page[page.length - 1].openedAt.toISOString() : null };
}

async function get(workspaceId, disputeId) {
  return view(await findOne(workspaceId, disputeId));
}

const refuse = (field, message) => new AppError('VALIDATION_ERROR', 'Invalid body', 422, [{ field, message }]);

/**
 * The payment a dispute is about: the one named, or else the order's last
 * gateway payment that took money. Null when the order has none (a payment
 * made outside the store's gateways is named by its provider instead).
 */
async function paymentFor(order, paymentId, transaction) {
  const where = { orderId: order.id, workspaceId: order.workspaceId, status: PAID };
  if (paymentId) {
    const payment = await db.Payment.findOne({ where: { ...where, id: paymentId }, transaction });
    if (!payment) throw refuse('paymentId', 'must be a payment of this order that took money');
    return payment;
  }
  const paid = await db.Payment.findAll({ where, order: [['createdAt', 'DESC']], transaction });
  return paid.find((p) => gateways.isGateway(p.providerCode)) || null;
}

/** Records a dispute on one of the store's orders; the order's timeline says it opened. */
async function create(workspaceId, body, req) {
  const id = await db.sequelize.transaction(async (transaction) => {
    const order = await db.Order.findOne({ where: { id: body.orderId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!order) throw new NotFoundError('Order');
    const payment = await paymentFor(order, body.paymentId, transaction);
    const providerCode = payment ? payment.providerCode : body.providerCode;
    if (!providerCode) throw refuse('providerCode', 'is required when the order has no online payment');
    // No more can be taken back than was paid: the payment when it is known, the order otherwise.
    const ceiling = Number(payment ? payment.amount : order.totalAmount);
    if (body.amount > ceiling) throw refuse('amount', `must be at most ${ceiling}, what was paid`);
    // A second case on the same order is almost always the first one recorded twice.
    const open = await db.PaymentDispute.count({ where: { workspaceId, orderId: order.id, status: OPEN }, transaction });
    if (open > 0) throw new ConflictError('This order already has an open dispute', 'DISPUTE_ALREADY_OPEN');

    const now = new Date();
    const openedAt = body.openedAt ? new Date(body.openedAt) : now;
    const status = 'needs_response';
    const dispute = await db.PaymentDispute.create(
      {
        workspaceId,
        orderId: order.id,
        paymentId: payment ? payment.id : null,
        providerCode,
        amount: body.amount,
        currency: order.currency,
        reason: body.reason,
        status,
        openedAt,
        respondBy: body.respondBy || null,
        note: body.note || null,
        recordedByUserId: req.user.id,
        statusHistory: [{ status, at: now.toISOString(), userId: req.user.id }],
      },
      { transaction }
    );
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'order.dispute_opened',
      entityType: 'Order',
      entityId: order.id,
      after: { status, amount: Number(dispute.amount), disputeReason: dispute.reason, providerCode },
      metadata: { disputeId: dispute.id },
      req,
      transaction,
    });
    return dispute.id;
  });
  return get(workspaceId, id);
}

/**
 * A new status, note or deadline. Moving to won, lost or accepted closes the
 * dispute (closedAt); moving back to an open status reopens it, as a bank's
 * second round does. The order's timeline gets a line when it closes or reopens.
 */
async function update(workspaceId, disputeId, body, req) {
  await db.sequelize.transaction(async (transaction) => {
    const dispute = await db.PaymentDispute.findOne({ where: { id: disputeId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!dispute) throw new NotFoundError('Dispute');
    const before = { status: dispute.status, note: dispute.note, respondBy: dispute.respondBy };
    const changes = {};
    if (body.note !== undefined) changes.note = body.note || null;
    if (body.respondBy !== undefined) changes.respondBy = body.respondBy || null;

    const moved = body.status !== undefined && body.status !== dispute.status;
    if (moved) {
      const now = new Date();
      changes.status = body.status;
      changes.closedAt = isClosed(body.status) ? now : null;
      changes.statusHistory = [...(dispute.statusHistory || []), { status: body.status, at: now.toISOString(), userId: req.user.id }];
    }
    await dispute.update(changes, { transaction });

    const after = { status: dispute.status, note: dispute.note, respondBy: dispute.respondBy };
    const closing = moved && isClosed(dispute.status);
    const reopening = moved && !closing && isClosed(before.status);
    if (closing || reopening) {
      await recordAudit({
        workspaceId,
        actorUserId: req.user.id,
        action: closing ? `order.dispute_${dispute.status}` : 'order.dispute_reopened',
        entityType: 'Order',
        entityId: dispute.orderId,
        before: { status: before.status },
        after: { status: dispute.status, amount: Number(dispute.amount) },
        metadata: { disputeId: dispute.id },
        req,
        transaction,
      });
    } else {
      // Not a line on the order: a note or the case moving on inside the gateway.
      await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'payment_dispute.update', entityType: 'PaymentDispute', entityId: dispute.id, before, after, req, transaction });
    }
  });
  return get(workspaceId, disputeId);
}

module.exports = { REASONS, STATUSES, OPEN, CLOSED, list, get, create, update };
