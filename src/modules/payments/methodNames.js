'use strict';

/**
 * The ways an order can be paid (orders.payment_method), in one place.
 *
 *   cod            cash on delivery
 *   card, wallet   online, through the store's gateway
 *   bank_transfer  recorded by staff for a transfer the merchant received
 *   cash           paid at the till, in hand (modules/pos; with card there, the
 *                  shop's own card machine). Only a till sale is paid so.
 *
 * The storefront checkout takes cod, card and wallet; staff order creation
 * takes every method.
 */

const ONLINE_METHODS = Object.freeze(['card', 'wallet']);
const STOREFRONT_METHODS = Object.freeze(['cod', ...ONLINE_METHODS]);
const ORDER_METHODS = Object.freeze(['cod', ...ONLINE_METHODS, 'bank_transfer']);

// What a till sale is paid with (modules/pos), and every method an order may hold.
const POS_METHODS = Object.freeze(['cash', 'card']);
const ALL_METHODS = Object.freeze([...ORDER_METHODS, 'cash']);

const isOnline = (method) => ONLINE_METHODS.includes(method);

module.exports = { ONLINE_METHODS, STOREFRONT_METHODS, ORDER_METHODS, POS_METHODS, ALL_METHODS, isOnline };
