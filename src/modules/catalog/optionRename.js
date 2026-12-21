'use strict';

const db = require('../../db/models');
const { scoped } = require('../../core/utils/scopedRepository');
const { ConflictError, NotFoundError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');

/*
 * An option's name and its values in other words ("الخيار" → "اللون"), changed
 * at once on the product (the names its display settings hang on) and on every
 * variant of it, archived ones too, so a restored one still fits. The variants
 * stay the same rows: stock, prices, carts and offers are untouched, and an
 * order keeps the words it was placed with.
 */

const own = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);

/** The same object with its keys in the new words. */
const renameKeys = (object, words) => Object.fromEntries(Object.entries(object).map(([key, value]) => [words(key), value]));

function renamedOption(option, name, word) {
  const out = { ...option, name };
  if (Array.isArray(option.values)) out.values = option.values.map(word);
  if (option.swatches) out.swatches = renameKeys(option.swatches, word);
  if (option.images) out.images = renameKeys(option.images, word);
  return out;
}

/**
 * `option` is the name as it is now, `name` the new one (left out = kept) and
 * `values` { old: new } for the values that change. Two names or two values
 * that would become the same: 409 OPTION_TAKEN, nothing is written.
 */
async function renameOption(workspaceId, productId, { option, name, values = {} }, req) {
  return db.sequelize.transaction(async (t) => {
    const product = await scoped(db.Product, workspaceId).findByPkOrThrow(productId, { transaction: t, lock: t.LOCK.UPDATE });
    const variants = await db.ProductVariant.findAll({ where: { workspaceId, productId }, order: [['id', 'ASC']], transaction: t, lock: t.LOCK.UPDATE });
    const using = variants.filter((variant) => own(variant.optionValues, option));
    const options = Array.isArray(product.options) ? product.options : [];
    const stored = options.find((o) => o.name === option);
    if (!using.length && !stored) throw new NotFoundError('Option');

    const next = name || option;
    const names = new Set([...options.map((o) => o.name), ...variants.flatMap((variant) => Object.keys(variant.optionValues || {}))]);
    if (next !== option && names.has(next)) throw new ConflictError('This product already has an option with this name', 'OPTION_TAKEN');

    const word = (value) => (own(values, value) ? values[value] : value);
    const known = new Set([...((stored && stored.values) || []), ...using.map((variant) => String(variant.optionValues[option]))]);
    if (new Set([...known].map(word)).size !== known.size) throw new ConflictError('Two values would have the same name', 'OPTION_TAKEN');

    const before = { options, option, values: [...known] };
    for (const variant of using) {
      const optionValues = Object.fromEntries(
        Object.entries(variant.optionValues).map(([key, value]) => (key === option ? [next, word(String(value))] : [key, value]))
      );
      await variant.update({ optionValues }, { transaction: t });
    }
    if (stored) await product.update({ options: options.map((o) => (o === stored ? renamedOption(o, next, word) : o)) }, { transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'product.option_rename',
      entityType: 'Product',
      entityId: product.id,
      before,
      after: { options: product.options, option: next, values: [...known].map(word) },
      req,
      transaction: t,
    });
    return product;
  });
}

module.exports = { renameOption };
