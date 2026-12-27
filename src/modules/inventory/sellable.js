'use strict';

const { Op } = require('sequelize');
const db = require('../../db/models');
const { InsufficientStockError } = require('../../core/errors/AppError');

/*
 * How many pieces the store can still sell, asked before an order exists. The
 * rule is inventoryService.reserve's own (on hand − reserved, unless the
 * variant oversells or its product takes pre-orders); that one, under its row
 * lock, stays the one that decides. These only tell the shopper early:
 *
 * - Cart: a line that would pass the stock is refused as it is added or raised,
 *   not after the checkout form is filled in.
 * - Product page: a quantity offer the stock can't fill is not offered, and its
 *   order form hears from the quote (shipping/shippingQuoteService.js) which
 *   variants it asks too many of, before the shopper fills it in.
 *
 * None says how many are left: the storefront never does (storefront/publicProduct.js).
 */

/** Pieces of `variant` that can be sold now; Infinity when nothing holds it back. `product` carries `preorder`. */
function sellablePieces(variant, product) {
  if (variant.allowOverselling) return Infinity;
  const available = Number(variant.stockOnHand) - Number(variant.reservedStock);
  if (!require('../preorders').publicView(product)) return Math.max(0, available);
  const { limit } = product.preorder;
  return limit === null || limit === undefined ? Infinity : Math.max(0, available + Number(limit));
}

/** The pieces cart lines hold: a combo's products, an offer's variants, or the variant itself. */
async function piecesOf(workspaceId, lines) {
  const plain = [];
  for (const line of lines) {
    if (!line.comboId) plain.push({ variantId: line.variantId, offerId: line.offerId, quantity: line.quantity });
    // A combo that can't be bought any more holds nothing; the cart shows it as unavailable.
    else plain.push(...(await require('../combos/comboPricing').expandItems(workspaceId, [{ comboId: line.comboId, comboSelection: line.comboSelection, quantity: line.quantity }]).catch(() => [])));
  }
  return require('../orders/orderUnits').physicalUnits(plain);
}

/**
 * The variants `lines` ask more pieces of than can be sold. `held` gives the
 * other lines to count with them (the rest of a cart); it is only asked when
 * something holds one of these variants back.
 */
async function shortVariants(workspaceId, lines, held = null) {
  const wanted = new Map();
  for (const piece of await piecesOf(workspaceId, lines)) wanted.set(piece.variantId, (wanted.get(piece.variantId) || 0) + piece.quantity);
  const variants = await db.ProductVariant.findAll({
    where: { id: [...wanted.keys()], workspaceId },
    attributes: ['id', 'productId', 'stockOnHand', 'reservedStock', 'allowOverselling'],
    include: [{ model: db.Product, as: 'product', attributes: ['id', 'preorder'] }],
  });
  const limited = variants.map((v) => ({ id: v.id, pieces: sellablePieces(v, v.product) })).filter((v) => v.pieces !== Infinity);
  if (limited.length === 0) return [];
  if (held) for (const piece of await piecesOf(workspaceId, await held())) if (wanted.has(piece.variantId)) wanted.set(piece.variantId, wanted.get(piece.variantId) + piece.quantity);
  return limited.filter((v) => wanted.get(v.id) > v.pieces).map((v) => v.id);
}

/**
 * Cart: 409 INSUFFICIENT_STOCK when `line` ({ variantId, offerId, quantity } or
 * { comboId, comboSelection, quantity }), with the cart's other lines of the
 * same variants, asks for more pieces than can be sold. `exceptItemId` is the
 * cart row `line` stands for.
 */
async function assertCartStock(workspaceId, cartId, line, exceptItemId = null) {
  const others = () =>
    db.CartItem.findAll({
      where: { cartId, ...(exceptItemId ? { id: { [Op.ne]: exceptItemId } } : {}) },
      attributes: ['variantId', 'offerId', 'quantity', 'comboId', 'comboSelection'],
    });
  if ((await shortVariants(workspaceId, [line], others)).length > 0) throw new InsufficientStockError('This quantity is more than the store has in stock');
}

/**
 * Product page: the product's quantity offers and bundle tiers its stock can
 * fill. A bundle mixes variants, so its tiers count all of them together; an
 * offer of one line is sold in any variant, so the best stocked one counts.
 * A sold-out product keeps them: its page already says so, and sells nothing.
 * `product` has its active variants and offers (with lines), as publicInclude loads them.
 */
function fillableBy(product) {
  const pieces = new Map((product.variants || []).map((v) => [v.id, sellablePieces(v, product)]));
  const all = [...pieces.values()].reduce((sum, n) => sum + n, 0);
  const best = Math.max(0, ...pieces.values());
  return {
    tier: (tier) => all === 0 || tier.quantity <= all,
    offer: (offer) => {
      const lines = offer.lines || [];
      if (all === 0 || lines.length === 0) return true;
      if (lines.length === 1) return lines[0].quantity <= best;
      return lines.every((line) => !pieces.has(line.variantId) || line.quantity <= pieces.get(line.variantId));
    },
  };
}

module.exports = { sellablePieces, shortVariants, assertCartStock, fillableBy };
