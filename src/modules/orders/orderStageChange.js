'use strict';

const db = require('../../db/models');
const { AppError, NotFoundError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const orderStock = require('../inventory/orderStock');
const confirmationService = require('../cod/confirmationService');
const carrierShipmentService = require('../shipping/carrierShipmentService');
const orderService = require('./orderService');
const statusHistory = require('./orderStatusHistory');
const { insertShipment, transitionShipment } = require('./shipmentLifecycle');
const storePickup = require('../shipping/storePickup');
const couriers = require('../couriers/couriersService');
const { dropReturnedTenders } = require('../payments/storeTenders');
const { isFree, movesFor } = require('./orderFreeStatus');
const {
  setConfirmationState,
  setFulfillmentState,
  isPaid,
  trackStage,
} = require('./orderStateService');

/**
 * PATCH /orders/:id/status — the merchant moves an order to another stage.
 *
 * The stage is derived (orderStage.js), so "set the stage" is never a column
 * write: each move is the existing operation that produces it — a
 * confirmation outcome, a shipment status, a cancellation — run exactly as
 * its own screen would run it. That keeps stock, the confirmation queue, the
 * courier, automations and the audit log in step whichever button was used.
 *
 * Only the moves in orderStateService.MANUAL_TARGETS can be asked for, unless
 * the order's status is the merchant's alone (orderFreeStatus.js): then any
 * stage can, and `moveFreely` takes the order there.
 */

/** The steps of one move share its transaction; a step asked for on its own has one of its own. */
const inTransaction = (outer, run) => (outer ? run(outer) : db.sequelize.transaction(run));

// The shipment status that puts an order in each stage.
const SHIPMENT_STATUS_FOR = Object.freeze({
  shipped: 'in_transit',
  out_for_delivery: 'out_for_delivery',
  delivered: 'delivered',
  delivery_failed: 'failed',
  returned: 'returned',
});

function assertManual(from, to, allowed) {
  if (allowed.includes(to)) return;
  throw new AppError('INVALID_STATUS_TRANSITION', `An order that is "${from}" is not moved to "${to}" by hand`, 409, { from, to, allowed });
}

/** The shipment the stage is read from: the newest one that was not cancelled. */
async function latestLiveShipment(workspaceId, orderId, transaction = null) {
  const rows = await db.Shipment.findAll({ where: { workspaceId, orderId }, order: [['createdAt', 'DESC'], ['id', 'DESC']], transaction });
  return rows.find((s) => s.status !== 'cancelled') || null;
}

/** unreachable / postponed recorded from the order page, as the queue would record it. */
async function followUp(workspaceId, orderId, { outcome, reason }, req, outer = null) {
  return inTransaction(outer, async (transaction) => {
    const order = await db.Order.findOne({ where: { id: orderId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!order) throw new NotFoundError('Order');
    confirmationService.assertOrderOpen(order);
    const task = await confirmationService.openTaskForOrder(workspaceId, order.id, transaction);
    await confirmationService.assertMayWorkFromOrder(task, req, transaction);
    await confirmationService.applyOutcome(task, order, { outcome, notes: reason, source: 'order_page' }, req, transaction);
  });
}

/** needs_follow_up → pending_confirmation: the order is due a call now. */
async function backToQueue(workspaceId, orderId, { reason }, req, outer = null) {
  return inTransaction(outer, async (transaction) => {
    const order = await db.Order.findOne({ where: { id: orderId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!order) throw new NotFoundError('Order');
    confirmationService.assertOrderOpen(order);
    const task = await confirmationService.openTaskForOrder(workspaceId, order.id, transaction);
    await confirmationService.assertMayWorkFromOrder(task, req, transaction);
    await task.update({ outcome: null, nextRetryAt: null }, { transaction });
    await setConfirmationState(workspaceId, order.id, 'pending', req, transaction);
    await trackStage(workspaceId, order.id, { req, transaction, reason });
  });
}

/**
 * Un-cancel. Takes the order's stock again (409 INSUFFICIENT_STOCK when it is
 * gone — the order stays cancelled), clears the cancellation, and puts a COD
 * order back in the call queue. A rejection recorded on a call is uncounted
 * from the customer, as a correction would. A gift card, credit or points the
 * cancellation gave back are no longer paid on it.
 */
async function reopen(workspaceId, orderId, { reason }, req, outer = null) {
  return inTransaction(outer, async (transaction) => {
    const order = await db.Order.findOne({ where: { id: orderId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!order) throw new NotFoundError('Order');
    if (!order.cancelledAt && order.confirmationState !== 'rejected') {
      throw new AppError('ORDER_NOT_CANCELLED', 'This order is not cancelled', 409);
    }
    const before = {
      cancelledAt: order.cancelledAt,
      cancellationReason: order.cancellationReason,
      confirmationState: order.confirmationState,
    };

    await orderStock.reserveOrderStock(
      { workspaceId, orderId: order.id, referenceType: 'order_reopened', actorUserId: req.user.id },
      transaction
    );
    if (!order.cancelledAt) {
      await db.Customer.update(
        { totalRejectedOrders: db.sequelize.literal('GREATEST(total_rejected_orders - 1, 0)') },
        { where: { id: order.customerId }, transaction }
      );
    }
    await dropReturnedTenders(order, req, transaction);
    await order.update({ cancelledAt: null, cancellationReason: null }, { transaction });
    await setConfirmationState(workspaceId, order.id, 'pending', req, transaction);
    if (order.paymentMethod === 'cod') {
      await confirmationService.openTaskForOrder(workspaceId, order.id, transaction);
    }
    await trackStage(workspaceId, order.id, { req, transaction, reason });

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'order.reopen',
      entityType: 'Order',
      entityId: order.id,
      before,
      after: { cancelledAt: null, confirmationState: 'pending' },
      metadata: reason ? { reason } : null,
      req,
      transaction,
    });
  });
}

/**
 * A move that is a shipment status. With no live shipment (the merchant
 * delivers by hand, or never recorded one) a manual shipment is created
 * first, so the order has something to carry the status and the dates.
 * `outer`: the transaction of a free move, which puts right the parcel it
 * finds, a returned one too, instead of recording a second one.
 */
async function moveShipment(workspaceId, orderId, from, to, { carrierCode, courierId, waybillNumber, trackingUrl }, req, outer = null) {
  // A locked order is not shipped by hand either: its address is hidden (orderLock).
  await require('./orderLock').assertUnlocked(workspaceId, orderId, { transaction: outer });
  let shipment = await latestLiveShipment(workspaceId, orderId, outer);
  // One of the store's own couriers, picked from its list: carried as its id and, for
  // everything that reads the text, its name.
  const courier = courierId ? await couriers.findForStore(workspaceId, courierId, { activeOnly: true }) : null;
  if (courier) carrierCode = courier.name;

  // An order marked delivered without any shipment (fulfillment_state only).
  if (!shipment && from === 'delivered' && to === 'returned') {
    await inTransaction(outer, (transaction) => setFulfillmentState(workspaceId, orderId, 'returned', req, transaction));
    return;
  }

  if (!shipment || (!outer && carrierShipmentService.FINISHED_STATUSES.includes(shipment.status))) {
    shipment = await inTransaction(outer, async (transaction) => {
      const order = await db.Order.findOne({ where: { id: orderId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
      if (!order) throw new NotFoundError('Order');
      // A free move has confirmed the order itself, paid or not (confirmByHand).
      if (!outer) carrierShipmentService.assertConfirmedOrPaid(order);
      await carrierShipmentService.assertNoActiveShipment(order.id, transaction);
      // A returned parcel that was restocked: its units are taken again.
      await require('./returnedStock').retakeForReship(workspaceId, order.id, req.user.id, transaction);
      const created = await insertShipment(
        {
          workspaceId,
          orderId: order.id,
          carrierCode: storePickup.isPickup(order) ? storePickup.CARRIER_CODE : carrierCode || 'manual',
          courierId: courier && !storePickup.isPickup(order) ? courier.id : null,
          waybillNumber: waybillNumber || null,
          trackingUrl: trackingUrl || null,
          status: 'created',
        },
        transaction
      );
      await recordAudit({
        workspaceId,
        actorUserId: req.user.id,
        action: 'shipment.create',
        entityType: 'Shipment',
        entityId: created.id,
        after: created.toJSON(),
        metadata: { source: 'status_change' },
        req,
        transaction,
      });
      return created;
    });
  }

  // Handing a live own-courier parcel (not one booked with a shipping company) to another courier.
  if (courier && shipment.courierId !== courier.id && !shipment.carrierResponse && shipment.carrierCode !== storePickup.CARRIER_CODE) {
    await shipment.update({ courierId: courier.id, carrierCode: courier.name }, { transaction: outer });
  }
  // Put back on its way: it has not been delivered after all.
  if (outer && shipment.deliveredAt && to !== 'returned') await shipment.update({ deliveredAt: null }, { transaction: outer });
  await orderService.updateShipment(workspaceId, orderId, shipment.id, { status: SHIPMENT_STATUS_FOR[to] }, req, outer);
}

/**
 * The parcel recorded by hand never left after all: its shipments are
 * cancelled and the order stands unshipped. If its returned parcel was put
 * back on the shelf, its units are taken again (409 INSUFFICIENT_STOCK when
 * they have been sold since), unless the order is about to be cancelled.
 */
async function takeParcelBack(order, { keepStock }, req, transaction) {
  const { workspaceId, id: orderId } = order;
  if (keepStock) await require('./returnedStock').retakeForReship(workspaceId, orderId, req.user.id, transaction);
  if (order.fulfillmentState !== 'unfulfilled') await setFulfillmentState(workspaceId, orderId, 'unfulfilled', req, transaction);
  const shipments = await db.Shipment.findAll({ where: { workspaceId, orderId }, transaction });
  for (const shipment of shipments.filter((s) => s.status !== 'cancelled')) {
    if (shipment.deliveredAt) await shipment.update({ deliveredAt: null }, { transaction });
    await transitionShipment(
      workspaceId,
      shipment,
      { status: 'cancelled' },
      { transaction, req, actorUserId: req.user.id, metadata: { source: 'status_change' } }
    );
  }
}

/**
 * The merchant's word that the order goes ahead, wherever it stood: the same
 * confirmation its own button records, with what follows from it (the
 * pay-per-order fee, taken once per order; 402 ORDER_LOCKED when it cannot
 * be). An order already confirmed, or paid and waiting on nobody, needs none.
 */
async function confirmByHand(workspaceId, orderId, { reason }, req, transaction) {
  const order = await db.Order.findOne({ where: { id: orderId, workspaceId }, transaction });
  if (order.confirmationState === 'confirmed') return;
  if (order.paymentMethod === 'cod') {
    await confirmationService.confirmFromOrder(workspaceId, orderId, { notes: reason || undefined }, req, transaction);
  } else if (!isPaid(order) || order.confirmationState !== 'pending') {
    await setConfirmationState(workspaceId, orderId, 'confirmed', req, transaction);
  }
}

/**
 * Any stage to any other, for an order no shipping company holds: first what
 * stands in the way is undone (a cancellation, a parcel recorded by hand),
 * then the new stage is reached as it always is. All of it in one transaction
 * and one row of the history, so a step refused half way leaves the order
 * where it was.
 */
async function moveFreely(workspaceId, orderId, from, to, data, reason, req) {
  if (to === 'cancelled') await orderService.askGatewayBeforeCancel(workspaceId, orderId);
  req.holdStageHistory = true;
  try {
    await db.sequelize.transaction(async (transaction) => {
      const order = await db.Order.findOne({ where: { id: orderId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
      // Moved, or booked with a courier, between the read and the lock.
      const now = await statusHistory.stageOf(orderId, transaction);
      if (now !== from || !(await isFree(order, transaction))) assertManual(now, to, []);

      if (from === 'cancelled') await reopen(workspaceId, orderId, { reason }, req, transaction);
      else if (SHIPMENT_STATUS_FOR[from] && !SHIPMENT_STATUS_FOR[to]) {
        await takeParcelBack(order, { keepStock: to !== 'cancelled' }, req, transaction);
      }

      if (to === 'cancelled') {
        await orderService.cancelOrder(workspaceId, orderId, { reason: reason || 'Cancelled' }, req, transaction);
      } else if (to === 'needs_follow_up') {
        await followUp(workspaceId, orderId, { outcome: data.followUp || 'unreachable', reason }, req, transaction);
      } else if (to === 'pending_confirmation') {
        // A reopened order is back in the queue already.
        if (from !== 'cancelled') await backToQueue(workspaceId, orderId, { reason }, req, transaction);
      } else if (to !== 'awaiting_payment') {
        await confirmByHand(workspaceId, orderId, { reason }, req, transaction);
        // The merchant took it on: it is not cancelled any more for an online payment that never came (payments/onlinePaymentService.expireOrder).
        if (order.paymentExpiresAt) await order.update({ paymentExpiresAt: null }, { transaction });
        if (SHIPMENT_STATUS_FOR[to]) await moveShipment(workspaceId, orderId, from, to, data, req, transaction);
        // The other shipment statuses say it themselves (shipmentLifecycle.SHIPMENT_FULFILLMENT).
        if (to === 'delivery_failed') await setFulfillmentState(workspaceId, orderId, 'partially_fulfilled', req, transaction);
      }

      req.holdStageHistory = false;
      await trackStage(workspaceId, orderId, { req, transaction, reason });
    });
  } finally {
    req.holdStageHistory = false;
  }
}

/**
 * @param {object} data { status, reason?, followUp?, acknowledgeManualCancel?,
 *                        carrierCode?, waybillNumber?, trackingUrl? }
 * @returns {Promise<object>} the order, as GET /orders/:id returns it
 */
async function changeStage(workspaceId, orderId, data, req) {
  const order = await db.Order.findOne({
    where: { id: orderId, workspaceId },
    attributes: ['id', 'source', 'deliveryMethod', 'paymentMethod', 'financialState'],
  });
  if (!order) throw new NotFoundError('Order');

  const from = await statusHistory.stageOf(orderId);
  const to = data.status;
  if (from === to) throw new AppError('STATUS_UNCHANGED', `This order is already "${to}"`, 409);
  const moves = await movesFor(order, from);
  assertManual(from, to, moves.stages);

  const reason = data.reason ? data.reason.trim() : null;
  // Read by orderStateService.trackStage: the history row carries the reason.
  req.stageChangeReason = reason;

  if (moves.free) {
    await moveFreely(workspaceId, orderId, from, to, data, reason, req);
  } else if (to === 'cancelled') {
    await orderService.cancelOrder(
      workspaceId,
      orderId,
      { reason: reason || 'Cancelled', acknowledgeManualCancel: Boolean(data.acknowledgeManualCancel) },
      req
    );
  } else if (from === 'cancelled') {
    await reopen(workspaceId, orderId, { reason }, req);
  } else if (to === 'ready_to_ship') {
    await confirmationService.confirmFromOrder(workspaceId, orderId, { notes: reason || undefined }, req);
  } else if (to === 'needs_follow_up') {
    await followUp(workspaceId, orderId, { outcome: data.followUp || 'unreachable', reason }, req);
  } else if (to === 'pending_confirmation') {
    await backToQueue(workspaceId, orderId, { reason }, req);
  } else {
    await moveShipment(workspaceId, orderId, from, to, data, req);
  }

  return orderService.getOrder(workspaceId, orderId);
}

module.exports = { changeStage };
