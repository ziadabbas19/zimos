'use strict';

const db = require('../../db/models');
const { NotFoundError } = require('../../core/errors/AppError');
const { snapshotToInput } = require('../catalog/customFields');

/**
 * A line the way the cart takes it (cartValidation.addItem), only the fields it
 * has: what a recovery link puts back and "Convert to order" orders. The
 * shopper's answers may come as the cart and the order keep them, labels included.
 */
const lineInput = (item) => {
  const customizations = Array.isArray(item.customizations) ? snapshotToInput(item.customizations) : item.customizations;
  return {
    variantId: item.variantId,
    ...(item.offerId ? { offerId: item.offerId } : {}),
    quantity: item.quantity,
    ...(item.options && item.options.length ? { options: item.options } : {}),
    ...(customizations && Object.keys(customizations).length ? { customizations } : {}),
    ...(item.comboId ? { comboId: item.comboId, comboSelection: item.comboSelection || [] } : {}),
  };
};

/** A whole combo on one line, at the combo's price; one no longer sold is refused like a gone product. */
async function priceCombo(workspaceId, item) {
  const line = await require('../combos/comboService').cartLine(workspaceId, item.comboId, item.comboSelection);
  if (line.unavailable) throw new NotFoundError('Combo');
  const { currency } = await db.ProductVariant.findOne({ where: { id: line.firstVariantId, workspaceId }, attributes: ['currency'] });
  return {
    productId: line.combo.items[0].productId,
    variantId: line.firstVariantId,
    productName: line.combo.name,
    variantOptions: null,
    offerName: null,
    quantity: item.quantity,
    lineTotalAmount: Number(line.unitPrice) * item.quantity,
    currency,
  };
}

module.exports = { lineInput, priceCombo };
