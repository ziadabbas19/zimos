'use strict';

const { Op } = require('sequelize');
const db = require('../../db/models');
const { AppError, NotFoundError, ValidationError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const inventoryService = require('../inventory/inventoryService');
const { orderStock, existingVariants } = require('../inventory/orderStock');
const { physicalUnits } = require('../orders/orderUnits');
const outbox = require('../../core/outbox/outbox');
const exchange = require('./returnExchange');
const { storeFeatureOn } = require('../../core/middleware/storeFeatures');

// The return.* domain events, for what follows a return (webhooks, automations), while a returns feature is on.
const eventsOn = () => storeFeatureOn('shopper_returns') || storeFeatureOn('return_exchanges');

// Fixed set of return reasons — the merchant picks a code, not free text.
const REASON_CODES = [
  'damaged',
  'defective',
  'wrong_item',
  'not_as_described',
  'no_longer_wanted',
  'arrived_late',
  'other',
];

async function orderIsDelivered(orderId, transaction) {
  const order = await db.Order.findByPk(orderId, { transaction });
  if (!order) return { order: null, delivered: false };
  // Cancelled after its delivery was undone: its stock came back with the cancellation.
  if (order.cancelledAt) return { order, delivered: false };
  if (order.fulfillmentState === 'fulfilled') return { order, delivered: true };
  // A parcel delivered and then sent back still counts (its stock comes back here, not through orders/returnedStock.js).
  const deliveredShipment = await db.Shipment.count({
    where: { orderId, [Op.or]: [{ status: 'delivered' }, { deliveredAt: { [Op.ne]: null } }] },
    transaction,
  });
  if (deliveredShipment > 0) return { order, delivered: true };
  // Delivered and then moved to returned: the same rule orders/returnedStock.js refuses its restock by.
  const everDelivered = await db.OrderStatusHistory.count({ where: { orderId, toStatus: 'delivered' }, transaction });
  return { order, delivered: everDelivered > 0 };
}

/**
 * How many of each order line returns already cover, refused ones aside
 * (Map: order item id → quantity). Read under the order's lock before a new
 * return is written, the merchant's or the shopper's, so the same pieces
 * cannot be returned twice.
 */
async function returnedUnits(workspaceId, orderId, transaction) {
  const earlier = await db.ReturnRequest.findAll({ where: { orderId, workspaceId, status: { [Op.ne]: 'rejected' } }, attributes: ['items'], transaction });
  const asked = new Map();
  for (const r of earlier) for (const l of r.items || []) asked.set(l.orderItemId, (asked.get(l.orderItemId) || 0) + Number(l.quantity));
  return asked;
}

async function createReturn(workspaceId, orderId, { reasonCode, reasonDetail, items, resolution: asked = 'refund' }, req) {
  // An exchange only while exchanges are on; off, a return is a refund, as before.
  const resolution = asked === 'exchange' && exchange.exchangesOn() ? 'exchange' : 'refund';
  return db.sequelize.transaction(async (transaction) => {
    await db.Order.findOne({ where: { id: orderId, workspaceId }, attributes: ['id'], lock: transaction.LOCK.UPDATE, transaction });
    const { order, delivered } = await orderIsDelivered(orderId, transaction);
    if (!order || order.workspaceId !== workspaceId) throw new NotFoundError('Order');
    if (!delivered) {
      throw new AppError('ORDER_NOT_DELIVERED', 'A return can only be opened once the order has been delivered', 409);
    }

    // Every line must reference a real item on this order and not ask for more
    // units than were ordered and not returned yet.
    const orderItems = await db.OrderItem.findAll({ where: { orderId: order.id }, transaction });
    const byId = new Map(orderItems.map((oi) => [oi.id, oi]));
    const asked = await returnedUnits(workspaceId, order.id, transaction);
    for (const line of items) {
      const oi = byId.get(line.orderItemId);
      if (!oi) throw new ValidationError([{ field: 'items.orderItemId', message: 'Order item is not on this order' }]);
      const left = Math.max(0, oi.quantity - (asked.get(oi.id) || 0));
      if (line.quantity > left) {
        throw new ValidationError([{ field: 'items.quantity', message: left ? `At most ${left} can be returned for this line` : 'This line is in a return already' }]);
      }
      // A line named twice counts twice.
      asked.set(oi.id, (asked.get(oi.id) || 0) + line.quantity);
    }

    // An exchange names, per line, the variant of the same product to send instead (returnExchange.js).
    const problems = await exchange.lineProblems(workspaceId, resolution, items, byId);
    if (problems.length) throw new ValidationError(problems);

    const reason = reasonDetail ? `${reasonCode}: ${reasonDetail}`.slice(0, 300) : reasonCode;
    const ret = await db.ReturnRequest.create(
      { workspaceId, orderId: order.id, reason, status: 'requested', items, resolution },
      { transaction }
    );

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'return.create',
      entityType: 'ReturnRequest',
      entityId: ret.id,
      after: ret.toJSON(),
      req,
      transaction,
    });
    // Webhooks and automations follow it, as for a shopper's request.
    if (eventsOn()) await outbox.record(transaction, 'return.requested', { workspaceId, returnId: ret.id, orderId: order.id, source: 'merchant', resolution });

    return ret;
  });
}

async function listReturnsForOrder(workspaceId, orderId) {
  const order = await db.Order.findOne({ where: { id: orderId, workspaceId } });
  if (!order) throw new NotFoundError('Order');
  return db.ReturnRequest.findAll({ where: { workspaceId, orderId }, order: [['createdAt', 'DESC']] });
}

async function listReturns(workspaceId, { status } = {}) {
  const where = { workspaceId };
  if (status) where.status = status;
  return db.ReturnRequest.findAll({ where, order: [['createdAt', 'DESC']] });
}

/**
 * Approves or rejects a requested return: the decision, the merchant's note
 * to the shopper and when it was made are kept on the return, an approved
 * exchange gets its replacement order (returnExchange.js), and
 * return.approved / return.rejected go to the outbox while a returns feature
 * is on.
 */
async function moderateReturn(workspaceId, returnId, { action, note = null, notifyCustomer, exchangeShippingAmount = 0 }, req) {
  return db.sequelize.transaction(async (transaction) => {
    const ret = await db.ReturnRequest.findOne({ where: { id: returnId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!ret) throw new NotFoundError('ReturnRequest');
    if (ret.status !== 'requested') {
      throw new AppError('RETURN_NOT_PENDING', `This return is already ${ret.status}`, 409);
    }
    const before = { status: ret.status };
    const status = action === 'approve' ? 'approved' : 'rejected';
    let replacement = null;
    if (status === 'approved' && ret.resolution === 'exchange') {
      replacement = await exchange.createReplacementOrder(workspaceId, ret, { shippingAmount: exchangeShippingAmount }, req, transaction);
    }
    await ret.update(
      { status, decisionNote: note ? String(note).trim().slice(0, 500) || null : null, decidedAt: new Date(), ...(replacement ? { exchangeOrderId: replacement.id } : {}) },
      { transaction }
    );

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: `return.${action}`,
      entityType: 'ReturnRequest',
      entityId: ret.id,
      before,
      after: { status, resolution: ret.resolution, exchangeOrderId: ret.exchangeOrderId, note: ret.decisionNote },
      metadata: typeof notifyCustomer === 'boolean' ? { notifyCustomer } : null,
      req,
      transaction,
    });
    if (eventsOn()) {
      await outbox.record(transaction, `return.${status}`, {
        workspaceId,
        returnId: ret.id,
        orderId: ret.orderId,
        resolution: ret.resolution,
        exchangeOrderId: ret.exchangeOrderId || null,
        ...(typeof notifyCustomer === 'boolean' ? { notifyCustomer } : {}),
      });
    }
    return ret;
  });
}

/**
 * The pieces returned lines put back, as the order took them: an offer line
 * counts offers, and an offer can hold several pieces or several variants
 * (orders/orderUnits.js). When the offer is the only one of its order, what
 * it held is read from the order's own stock movements, so an offer the
 * merchant changed since gives back what was sold.
 */
async function returnedPieces(workspaceId, orderId, returned, orderItems, transaction) {
  const offerIds = [...new Set(orderItems.map((oi) => oi.offerId).filter(Boolean))];
  const pieces = await physicalUnits(returned, transaction);
  if (offerIds.length !== 1) return pieces;
  const { reserved, stamped } = await orderStock(workspaceId, orderId, transaction);
  if (!stamped) return pieces;
  const inOffers = new Map(reserved);
  for (const oi of orderItems) if (!oi.offerId && oi.variantId) inOffers.set(oi.variantId, (inOffers.get(oi.variantId) || 0) - oi.quantity);
  const sold = orderItems.filter((oi) => oi.offerId);
  const offers = sold.reduce((sum, oi) => sum + oi.quantity, 0);
  const perOffer = [...inOffers].filter(([, quantity]) => quantity !== 0).map(([variantId, quantity]) => ({ variantId, quantity: quantity / offers }));
  // Lines of one offer in different variants: each holds its own, as its line says.
  const clear = new Set(sold.map((oi) => oi.variantId)).size === 1 && perOffer.length > 0 && perOffer.every((p) => p.quantity > 0 && Number.isInteger(p.quantity));
  if (!clear) return pieces;
  return returned.flatMap((line) => (line.offerId ? perOffer.map((p) => ({ variantId: p.variantId, quantity: p.quantity * line.quantity })) : [line]));
}

// Separate restock step — approving a return never moves stock. Adds the
// units back via inventoryService.returnRestock and stamps restockedAt so
// it can't run twice.
async function restockReturn(workspaceId, returnId, req) {
  return db.sequelize.transaction(async (transaction) => {
    const ret = await db.ReturnRequest.findOne({
      where: { id: returnId, workspaceId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!ret) throw new NotFoundError('ReturnRequest');
    if (ret.status !== 'approved' && ret.status !== 'received') {
      throw new AppError('RETURN_NOT_APPROVED', 'Only an approved return can be restocked', 409);
    }
    if (ret.restockedAt) throw new AppError('RETURN_ALREADY_RESTOCKED', 'This return has already been restocked', 409);
    // Locked, so a cancel at the same moment waits: cancelling gave the units back, and one piece comes back once.
    const order = await db.Order.findOne({ where: { id: ret.orderId, workspaceId }, attributes: ['id', 'cancelledAt'], transaction, lock: transaction.LOCK.UPDATE });
    if (order && order.cancelledAt) {
      throw new AppError('RETURN_ORDER_CANCELLED', 'This order was cancelled, and its units are back in stock already', 409);
    }

    const orderItems = await db.OrderItem.findAll({ where: { orderId: ret.orderId }, transaction });
    const byId = new Map(orderItems.map((oi) => [oi.id, oi]));

    const returned = ret.items
      .map((line) => ({ line, oi: byId.get(line.orderItemId) }))
      .filter(({ oi }) => oi && oi.variantId)
      .map(({ line, oi }) => ({ variantId: oi.variantId, offerId: oi.offerId, quantity: line.quantity }));
    const held = await returnedPieces(workspaceId, ret.orderId, returned, orderItems, transaction);
    // A variant deleted since has no stock to go back to.
    const present = await existingVariants(workspaceId, held.map((p) => p.variantId), transaction);
    const pieces = held.filter((p) => present.has(p.variantId));
    await inventoryService.lockVariants(workspaceId, pieces.map((p) => p.variantId), transaction);
    for (const piece of pieces) {
      await inventoryService.returnRestock(
        {
          workspaceId,
          variantId: piece.variantId,
          quantity: piece.quantity,
          referenceType: 'return_restock',
          referenceId: ret.id,
          actorUserId: req.user.id,
        },
        transaction
      );
    }

    await ret.update({ status: 'received', restockedAt: new Date() }, { transaction });

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'return.restock',
      entityType: 'ReturnRequest',
      entityId: ret.id,
      after: { restockedAt: ret.restockedAt, status: 'received' },
      req,
      transaction,
    });
    if (eventsOn()) await outbox.record(transaction, 'return.received', { workspaceId, returnId: ret.id, orderId: ret.orderId, resolution: ret.resolution });

    return ret;
  });
}

module.exports = {
  REASON_CODES,
  returnedUnits,
  createReturn,
  listReturnsForOrder,
  listReturns,
  moderateReturn,
  restockReturn,
};
