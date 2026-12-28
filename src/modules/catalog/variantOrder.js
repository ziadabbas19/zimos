'use strict';

const db = require('../../db/models');
const { scoped } = require('../../core/utils/scopedRepository');
const { AppError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');

/*
 * The order a product's variants stand in. The first one is what the store
 * opens on, and the page's colours and sizes are listed as the variants first
 * name them, so moving a variant up moves its colour up. A product nobody
 * ordered has no positions: its variants stand in the order they were made.
 */

/**
 * Variants by their place; one without (nobody ordered the product, or it was
 * added after) goes last, the oldest first. Never the order the database gave
 * them in: that changes whenever a row is written, so one sale moved a size.
 */
function inOrder(variants) {
  const place = (variant) => (Number.isInteger(variant.position) ? variant.position : Number.MAX_SAFE_INTEGER);
  return [...(variants || [])].sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/** The display settings' own list of values, in the order the variants now name them. */
function optionsInOrder(options, variants) {
  return options.map((option) => {
    if (!Array.isArray(option.values)) return option;
    const named = [...new Set(variants.map((variant) => (variant.optionValues || {})[option.name]).filter(Boolean).map(String))];
    const kept = named.filter((value) => option.values.includes(value));
    return { ...option, values: [...kept, ...option.values.filter((value) => !kept.includes(value))] };
  });
}

/**
 * Sets the order: `variantIds` lists the product's variants first to last, and
 * any left out keep their order after them. Every listed id must be one of the
 * product's. Stock, prices and carts are untouched.
 */
async function reorderVariants(workspaceId, productId, variantIds, req) {
  return db.sequelize.transaction(async (t) => {
    const product = await scoped(db.Product, workspaceId).findByPkOrThrow(productId, { transaction: t, lock: t.LOCK.UPDATE });
    // Locked in id order, as an order's stock is, so the two never wait on each other.
    const variants = await db.ProductVariant.findAll({ where: { workspaceId, productId }, order: [['id', 'ASC']], transaction: t, lock: t.LOCK.UPDATE });
    const byId = new Map(variants.map((variant) => [variant.id, variant]));
    const foreign = variantIds.filter((id) => !byId.has(id));
    if (foreign.length > 0) {
      throw new AppError('VARIANT_NOT_IN_PRODUCT', 'Some variants are not of this product', 422, [
        { field: 'variantIds', message: 'Not a variant of this product', ids: foreign },
      ]);
    }
    const listed = new Set(variantIds);
    const order = [...variantIds.map((id) => byId.get(id)), ...inOrder(variants).filter((variant) => !listed.has(variant.id))];
    for (const [position, variant] of order.entries()) {
      if (variant.position !== position) await variant.update({ position }, { transaction: t });
    }
    if (Array.isArray(product.options) && product.options.length > 0) {
      await product.update({ options: optionsInOrder(product.options, order.filter((variant) => variant.status === 'active')) }, { transaction: t });
    }
    const ids = order.map((variant) => variant.id);
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'product.reorder_variants',
      entityType: 'Product',
      entityId: product.id,
      after: { variantIds: ids },
      req,
      transaction: t,
    });
    return { variantIds: ids };
  });
}

module.exports = { inOrder, reorderVariants };
