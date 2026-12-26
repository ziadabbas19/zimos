'use strict';

/**
 * `GET /orders?view=list`: each order without what only its own page reads.
 *
 * A page of fifty orders is asked for on every visit, filter and return to the
 * orders screen, and most of its weight was never drawn there: the shopper's
 * browser and device, how the price was worked out, the ad they came from.
 * GET /orders/:orderId still answers with everything, and so does the list
 * without `view`: only the dashboard's own list asks for the short one.
 *
 * What is left out is named, not what is kept: a column added to orders later
 * is in the list until someone decides it is not needed there.
 */

const ORDER_LEFT_OUT = new Set([
  'workspaceId',
  'websiteId',
  'idempotencyKey',
  // The shopper's device and visit (the order's page and Fraud protection).
  'ipAddress',
  'userAgent',
  'deviceId',
  'attribution',
  'sessionStats',
  'adMatch',
  'purchaseEventSentAt',
  'riskReasons',
  // How the price and the parcel were worked out.
  'discountsSnapshot',
  'shippingSnapshot',
  'weightTierSnapshot',
  'totalWeightGrams',
  'weightEstimated',
  'shipmentDraft',
  // Read on the order's page only.
  'checkoutFields',
  'giftOptions',
  'notes',
  'cancellationReason',
  'linkedFromOrderId',
  'completedAt',
  'paymentExpiresAt',
  'posLocationId',
  'posUserId',
  'posCashReceivedAmount',
]);

const ITEM_LEFT_OUT = new Set([
  'orderId',
  'offerId',
  'comboId',
  'comboKey',
  'unitCostAmount',
  'unitWeightGrams',
  'preorderShipsAt',
  'customizations',
  'optionsSnapshot',
  'createdAt',
  'updatedAt',
]);

const without = (row, leftOut) => Object.fromEntries(Object.entries(row).filter(([key]) => !leftOut.has(key)));

function forList(order) {
  const row = without(order, ORDER_LEFT_OUT);
  if (Array.isArray(order.items)) row.items = order.items.map((item) => without(item, ITEM_LEFT_OUT));
  return row;
}

module.exports = { forList };
