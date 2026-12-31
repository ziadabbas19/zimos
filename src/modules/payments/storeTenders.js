'use strict';

const { Op } = require('sequelize');
const db = require('../../db/models');
const { setFinancialState } = require('../orders/orderStateService');

// Store-held tenders: refunded to the card or the balance, never through a gateway.
const STORE_TENDERS = ['gift_card', 'store_credit', 'loyalty'];

/**
 * A cancelled or rejected order gives its gift card, store credit and points
 * back (giftCards, storeCredit, loyalty: a refund with no staff member on it,
 * "Order cancelled: ..."). When such an order comes back, that part is no
 * longer paid: it comes off what the order was paid and off what was refunded,
 * so the courier collects it. A refund the merchant made stays as it is.
 *
 * The payment is closed as refunded, so nothing gives it back a second time
 * and it is taken off once, however often the order goes and comes back.
 *
 * In the caller's transaction, with the order locked and before its
 * cancellation or rejection is cleared.
 */
async function dropReturnedTenders(order, req, transaction) {
  const payments = await db.Payment.findAll({ where: { workspaceId: order.workspaceId, orderId: order.id, providerCode: STORE_TENDERS, status: 'captured' }, transaction });
  let returned = 0;
  for (const payment of payments) {
    const amount = Number(
      await db.Refund.sum('amount', { where: { paymentId: payment.id, status: 'processed', processedByUserId: null, reason: { [Op.startsWith]: 'Order cancelled:' } }, transaction })
    );
    if (!amount) continue;
    await payment.update({ status: 'refunded' }, { transaction });
    returned += amount;
  }
  if (!returned) return;
  const amountPaid = Math.max(0, Number(order.amountPaid) - returned);
  const amountRefunded = Math.max(0, Number(order.amountRefunded) - returned);
  await order.update({ amountPaid, amountRefunded }, { transaction });
  const state = amountRefunded > 0 ? 'partially_refunded' : amountPaid > 0 ? 'partially_paid' : 'pending';
  await setFinancialState(order.workspaceId, order.id, state, req, transaction);
}

module.exports = { STORE_TENDERS, dropReturnedTenders };
