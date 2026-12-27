'use strict';

/*
 * "Round totals down to a whole pound" (settings.checkout_settings.round_total,
 * off by default). A percentage taken off a price leaves piastres nobody at the
 * door has change for; with the switch on, a shopper's order drops them.
 *
 * What is dropped is a discount of its own in the order's discounts snapshot
 * ({ kind: 'rounding', amount }) and part of its discount, so the subtotal, the
 * discount, the delivery and the total still add up everywhere they are read.
 * It never raises a total. An order repriced later (an upsell, an edit) is
 * rounded again only when it was rounded when placed.
 *
 * The storefront makes the same cut on the totals it shows (lib/roundTotal.ts).
 */

const WHOLE = 100;

const enabled = (settings) => ((settings && settings.checkout_settings) || {}).round_total === true;

/** What comes off `total` (minor units); nothing from a total under one whole unit, which would leave it free. */
function cut(total) {
  const amount = Number(total);
  return Number.isInteger(amount) && amount >= WHOLE ? amount % WHOLE : 0;
}

const isEntry = (d) => Boolean(d) && d.kind === 'rounding';
const entry = (amount) => ({ kind: 'rounding', amount });

/** An order's snapshot without its rounding, and how much that was (0: it was not rounded). */
function split(discountsSnapshot) {
  const all = discountsSnapshot || [];
  return {
    rest: all.filter((d) => !isEntry(d)),
    amount: all.filter(isEntry).reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
  };
}

module.exports = { enabled, cut, entry, split };
