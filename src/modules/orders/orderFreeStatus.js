'use strict';

const { Op } = require('sequelize');
const db = require('../../db/models');
const { storeFeatureOn } = require('../../core/middleware/storeFeatures');
const { nextStages, isPaid } = require('./orderStateService');
const { STAGES } = require('./orderStage');
const storePickup = require('../shipping/storePickup');

/**
 * Which stages a merchant may move an order to (STORE_FEATURES
 * free_order_status).
 *
 * Zimos builds the store; the parcel is worked wherever the merchant works it.
 * So while no shipping company holds the order, its status is the merchant's
 * to write: any stage from any other, back as well as forward. A mistaken
 * "Delivered" is put right, a shipped order is cancelled.
 *
 * Once an order is booked with a connected courier, the courier says where the
 * parcel is, and only the moves of orderStateService.MANUAL_TARGETS are left,
 * as for every order while the feature is off.
 */
const FEATURE = 'free_order_status';

/** The stages an order stands in before anything is sent, by how it is paid. */
function stagesBeforeShipping(order) {
  if (order.paymentMethod === 'cod') return ['pending_confirmation', 'needs_follow_up', 'ready_to_ship'];
  // Paid or not is the payment's to say, never a status: an unpaid order is not made "ready" by hand.
  return isPaid(order) ? ['ready_to_ship'] : ['awaiting_payment'];
}

/** Whether the order's status is the merchant's alone. */
async function isFree(order, transaction = null) {
  if (!storeFeatureOn(FEATURE)) return false;
  // A till sale left the shelf as it was rung up: cancelling has no units to give back, a return has.
  if (order.source === require('../pos/posService').SOURCE) return false;
  // Required here: carrierShipmentService loads the orders module.
  const { isCarrierBooked } = require('../shipping/carrierShipmentService');
  const shipments = await db.Shipment.findAll({ where: { orderId: order.id }, transaction });
  if (shipments.some((s) => s.status !== 'cancelled' && isCarrierBooked(s))) return false;
  // The units of a return are back on the shelf already: cancelling the order would give them back twice.
  const restocked = await db.ReturnRequest.count({ where: { orderId: order.id, restockedAt: { [Op.ne]: null } }, transaction });
  return restocked === 0;
}

/** Every other stage of a free order: the usual next ones first, cancelling last. */
function freeStages(order, stage) {
  const before = stagesBeforeShipping(order);
  const possible = STAGES.filter((s) => {
    if (s === stage || s === 'cancelled') return false;
    if (['awaiting_payment', 'pending_confirmation', 'needs_follow_up', 'ready_to_ship'].includes(s)) return before.includes(s);
    // A pickup order never rides with a courier.
    return !(storePickup.isPickup(order) && storePickup.COURIER_STAGES.includes(s));
  });
  const usual = nextStages(stage).filter((s) => possible.includes(s));
  return [...usual, ...possible.filter((s) => !usual.includes(s)), ...(stage === 'cancelled' ? [] : ['cancelled'])];
}

/**
 * The stages PATCH /orders/:id/status accepts for this order now.
 * @returns {Promise<{ free: boolean, stages: string[] }>}
 */
async function movesFor(order, stage, transaction = null) {
  if (stage && (await isFree(order, transaction))) return { free: true, stages: freeStages(order, stage) };
  const stages = nextStages(stage);
  return { free: false, stages: storePickup.isPickup(order) ? stages.filter((s) => !storePickup.COURIER_STAGES.includes(s)) : stages };
}

module.exports = { FEATURE, isFree, freeStages, movesFor };
