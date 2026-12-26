'use strict';

const { QueryTypes } = require('sequelize');
const db = require('../../db/models');
const { AppError } = require('../../core/errors/AppError');

/**
 * Where a variant's units are. The rule every other file of this module keeps:
 *
 *   product_variants.stock_on_hand is the store's total, as it always was.
 *   Units at a location other than the default are location_stock rows;
 *   units on their way are the lines of transfers in transit. The default
 *   location holds the rest:
 *
 *     default = stock_on_hand − placed elsewhere − in transit
 *
 * Orders, reservations and returns work on the total and so draw from the
 * default, untouched. Two things keep the default from going below zero:
 *
 *  - a unit leaves the default (to a location, or on a transfer) only out of
 *    its free part, default − reserved_stock, so no location takes a unit an
 *    order holds;
 *  - a decrease of the total (inventoryService.adjustStock and commit, the
 *    variant table's stock column) is refused when the default cannot cover
 *    it (assertDefaultCovers).
 *
 * Callers hold the variant row FOR UPDATE (inventoryService.lockVariant), and
 * every writer of location_stock or of a transfer's status locks the variants
 * it touches first, so the sums read here cannot move under them. Lock order
 * everywhere: transfer, then locations, then variants in id order.
 */

/** Units of each variant held outside the default (at other locations or in transit). */
async function placedElsewhere(variantIds, transaction) {
  const placed = new Map(variantIds.map((id) => [id, 0]));
  if (variantIds.length === 0) return placed;
  const rows = await db.sequelize.query(
    `SELECT variant_id, sum(units)::int AS units FROM (
       SELECT variant_id, quantity AS units FROM location_stock WHERE variant_id IN (:ids)
       UNION ALL
       SELECT i.variant_id, i.quantity_sent FROM stock_transfer_items i
         JOIN stock_transfers t ON t.id = i.transfer_id AND t.status = 'in_transit'
        WHERE i.variant_id IN (:ids)
     ) held GROUP BY variant_id`,
    { replacements: { ids: variantIds }, type: QueryTypes.SELECT, transaction }
  );
  for (const row of rows) placed.set(row.variant_id, Number(row.units));
  return placed;
}

/** Units in transit per variant (part of placedElsewhere, told apart for the product view). */
async function inTransit(variantIds, transaction) {
  const moving = new Map(variantIds.map((id) => [id, 0]));
  if (variantIds.length === 0) return moving;
  const rows = await db.sequelize.query(
    `SELECT i.variant_id, sum(i.quantity_sent)::int AS units FROM stock_transfer_items i
       JOIN stock_transfers t ON t.id = i.transfer_id AND t.status = 'in_transit'
      WHERE i.variant_id IN (:ids) GROUP BY 1`,
    { replacements: { ids: variantIds }, type: QueryTypes.SELECT, transaction }
  );
  for (const row of rows) moving.set(row.variant_id, Number(row.units));
  return moving;
}

/** The default's units of a locked variant, and what of them may leave (not held by orders). */
async function defaultOf(variant, transaction) {
  const placed = (await placedElsewhere([variant.id], transaction)).get(variant.id);
  const units = variant.stockOnHand - placed;
  return { units, free: Math.max(0, units - variant.reservedStock), placed };
}

/** What of each variant may leave the default, by variant id: one read, however many variants. */
async function freeOfDefault(variants, transaction) {
  const placed = await placedElsewhere(variants.map((v) => v.id), transaction);
  return new Map(variants.map((v) => [v.id, Math.max(0, v.stockOnHand - placed.get(v.id) - v.reservedStock)]));
}

const shortError = (details) =>
  new AppError(
    'DEFAULT_LOCATION_SHORT',
    'Other locations hold these units. Move them back to the main location before taking them off the stock',
    409,
    details
  );

/**
 * A decrease of a locked variant's total to `newStockOnHand`: refused when
 * the default could not cover it, i.e. the total would drop below what other
 * locations and transfers in transit hold.
 */
async function assertDefaultCovers(variant, newStockOnHand, transaction) {
  if (newStockOnHand >= variant.stockOnHand) return;
  const placed = (await placedElsewhere([variant.id], transaction)).get(variant.id);
  if (newStockOnHand >= placed) return;
  throw shortError({ variantId: variant.id, needed: variant.stockOnHand - newStockOnHand, placedElsewhere: placed });
}

/**
 * A sale at `location` (the till, modules/pos) takes `quantity` units of a
 * locked variant from there, before inventoryService.commit takes them off
 * the total. The sale's order has already reserved them on the total.
 *
 *  - another location: its location_stock row, locked, goes down; fewer
 *    units than asked is refused. The default then still covers the commit.
 *  - the default: only its units no other order holds. `reservedStock`
 *    counts this sale's own reservation, so the others' are reservedStock
 *    less `quantity`.
 *
 * Overselling and pre-orders do not reach a till: it sells what is there.
 * The caller holds the location FOR SHARE (so it is not archived meanwhile)
 * and the variant FOR UPDATE: lock order location, variant, location_stock row.
 */
async function takeAt(location, variant, quantity, transaction) {
  const short = (free) =>
    new AppError('INSUFFICIENT_STOCK_AT_LOCATION', 'The location does not hold these units', 409, [
      { variantId: variant.id, requested: quantity, free: Math.max(0, free) },
    ]);
  if (location.isDefault) {
    const { units } = await defaultOf(variant, transaction);
    const free = units - (variant.reservedStock - quantity);
    if (free < quantity) throw short(free);
    return;
  }
  const row = await db.LocationStock.findOne({ where: { locationId: location.id, variantId: variant.id }, transaction, lock: transaction.LOCK.UPDATE });
  const held = row ? row.quantity : 0;
  if (held < quantity) throw short(held);
  if (held === quantity) await row.destroy({ transaction });
  else await row.update({ quantity: held - quantity }, { transaction });
}

module.exports = { placedElsewhere, inTransit, defaultOf, freeOfDefault, assertDefaultCovers, shortError, takeAt };
