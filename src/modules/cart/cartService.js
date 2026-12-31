'use strict';

const { effectiveVariantPrice } = require('../catalog/productPage');

const crypto = require('crypto');
const db = require('../../db/models');
const { NotFoundError, AppError } = require('../../core/errors/AppError');
const { toPublicVariant, toLineProduct } = require('../storefront/publicProduct');
const { resolveCustomizations, sameCustomizations, snapshotToInput, bindUploadsToCart } = require('../catalog/customFields');
const { customFieldsDelta } = require('../catalog/customFieldPricing');
const productTests = require('../catalog/productTests');
const menuOptions = require('../catalog/menuOptions');

function generateGuestToken() {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * Resolves the cart for a guest token, creating one if the token is missing
 * or doesn't match an active cart in THIS workspace. A guest token from
 * another workspace never resolves here — carts are workspace-scoped like
 * everything else, so a token can't be replayed across tenants.
 */
async function getOrCreateCart(workspaceId, guestToken) {
  if (guestToken) {
    const existing = await db.Cart.findOne({ where: { workspaceId, guestToken, status: 'active' } });
    if (existing) return existing;
  }
  const token = generateGuestToken();
  return db.Cart.create({ workspaceId, guestToken: token, status: 'active' });
}

async function getCart(workspaceId, cartId) {
  const cart = await db.Cart.findOne({
    where: { id: cartId, workspaceId },
    include: [
      {
        model: db.CartItem,
        as: 'items',
        include: [
          // The product rides along for its countdown offer (catalog/productPage.js) and to name and picture its line.
          { model: db.ProductVariant, as: 'variant', include: [{ model: db.Product, as: 'product', attributes: ['id', 'name', 'slug', 'status', 'media', 'pageSettings', 'customFields'] }] },
          { model: db.Offer, as: 'offer' },
        ],
      },
    ],
    // Lines in the order they were added. Without it Postgres may return a line
    // it just updated (a merged add, a new quantity) after the others.
    order: [
      [{ model: db.CartItem, as: 'items' }, 'createdAt', 'ASC'],
      [{ model: db.CartItem, as: 'items' }, 'id', 'ASC'],
    ],
  });
  if (!cart) throw new NotFoundError('Cart');
  // A product A/B test prices plain lines for whoever filled the cart (catalog/productTests.js).
  const testPrices = await productTests.visitorPrices(workspaceId, (cart.items || []).filter((i) => !i.offerId).map((i) => i.variantId), cart.visitorId);
  // Quantity bundles lower the lines they cover, as they will on the order.
  const optionIndex = await menuOptions.choiceIndex(workspaceId, (cart.items || []).map((i) => i.selectedOptions));
  const totals = withComputedTotals(cart, testPrices, optionIndex);
  await priceCombos(workspaceId, cart, totals);
  await markUnavailable(workspaceId, cart, totals);
  return require('../bundles/bundlePricing').applyToCartTotals(workspaceId, cart, totals);
}

/**
 * A combo's line (modules/combos) at the combo's price now, with what it
 * holds; one that can no longer be bought (archived, a product gone, combos
 * off) shows `unavailable` and counts nothing. The checkout prices it again.
 */
async function priceCombos(workspaceId, cart, totals) {
  const rows = cart.items || [];
  if (!rows.some((row) => row.comboId)) return;
  const comboService = require('../combos/comboService');
  for (const [index, item] of totals.items.entries()) {
    const row = rows[index];
    if (!row || !row.comboId) continue;
    const line = await comboService.cartLine(workspaceId, row.comboId, row.comboSelection);
    const unit = line.unavailable ? 0 : line.unitPrice;
    Object.assign(item, {
      comboId: row.comboId,
      comboSelection: row.comboSelection || [],
      combo: line.unavailable ? null : line.combo,
      unavailable: Boolean(line.unavailable),
      fullUnitPrice: line.unavailable ? null : line.fullUnitPrice,
      currentUnitPrice: unit,
      priceChanged: !line.unavailable && Number(unit) !== Number(row.unitPriceSnapshot),
      lineTotal: Number(unit) * item.quantity,
    });
  }
  totals.subtotal = totals.items.reduce((sum, i) => sum + i.lineTotal, 0);
}

/**
 * A plain line that can no longer be bought — its product, variant or offer
 * taken off sale, a menu choice of it gone — shows `unavailable` and counts
 * nothing, as a combo's line does; the checkout would refuse it.
 */
async function markUnavailable(workspaceId, cart, totals) {
  const plain = (cart.items || []).filter((row) => !row.comboId && row.variant);
  if (plain.length === 0) return;
  const forSale = (row) =>
    row.variant.status === 'active' && Boolean(row.variant.product) && row.variant.product.status === 'active' && (!row.offerId || Boolean(row.offer && row.offer.status === 'active'));
  const stale = await menuOptions.staleSelections(workspaceId, plain.map((row) => ({ id: row.id, productId: row.variant.productId, selection: row.selectedOptions })));
  const gone = new Set(plain.filter((row) => !forSale(row) || stale.has(row.id)).map((row) => row.id));
  for (const item of totals.items) {
    if (gone.has(item.id)) Object.assign(item, { unavailable: true, currentUnitPrice: 0, extrasAmount: 0, priceChanged: false, lineTotal: 0 });
  }
  totals.subtotal = totals.items.reduce((sum, i) => sum + i.lineTotal, 0);
}

/**
 * Why an order from this cart was refused, when it is lines that can no
 * longer be bought: the refusal that names them, or null.
 */
async function unavailableRefusal(workspaceId, guestToken) {
  const row = await db.Cart.findOne({ where: { workspaceId, guestToken, status: 'active' }, attributes: ['id'] });
  const lines = row ? (await getCart(workspaceId, row.id)).items.filter((i) => i.unavailable) : [];
  if (lines.length === 0) return null;
  return new AppError('CART_ITEM_UNAVAILABLE', 'Something in the cart is no longer available', 422, lines.map((i) => ({ itemId: i.id, variantId: i.variantId })));
}

/** A whole combo as one cart line; the same combo with the same picks adds to its line. */
/**
 * Adds `line` to the cart, or its quantity to the line `same` finds. The cart
 * is locked first, so two taps at once neither make two lines nor lose one of
 * the two; what fits (stock, the maximum per order) is asked before, and again
 * at checkout.
 */
async function putLine(cartId, line, same) {
  await db.sequelize.transaction(async (transaction) => {
    await db.Cart.findByPk(cartId, { attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    const existing = (await db.CartItem.findAll({ where: { cartId }, transaction })).find(same);
    if (existing) await existing.update({ quantity: existing.quantity + line.quantity, unitPriceSnapshot: line.unitPriceSnapshot }, { transaction });
    else await db.CartItem.create({ cartId, ...line }, { transaction });
  });
}

async function addCombo(workspaceId, cartId, { comboId, comboSelection, quantity }) {
  const pricing = require('../combos/comboPricing');
  const combo = await pricing.activeCombo(workspaceId, comboId);
  const components = await pricing.resolveComponents(workspaceId, combo, comboSelection);
  const price = pricing.priceComponents(combo, components);
  // Only the components the shopper picks, in the combo's order: the same picks are the same line.
  const selection = components.filter(({ item }) => item.pickVariant).map(({ item, variant }) => ({ itemId: item.id, variantId: variant.id }));
  const sameLine = (line) => line.comboId === combo.id && JSON.stringify(line.comboSelection || []) === JSON.stringify(selection);
  const existing = (await db.CartItem.findAll({ where: { cartId } })).find(sameLine);
  // Every product of it in stock for this many, with what else the cart holds (inventory/sellable.js).
  await require('../inventory/sellable').assertCartStock(workspaceId, cartId, { comboId: combo.id, comboSelection: selection, quantity: (existing ? existing.quantity : 0) + quantity }, existing ? existing.id : null);
  await putLine(cartId, { variantId: components[0].variant.id, comboId: combo.id, comboSelection: selection, quantity, unitPriceSnapshot: price.total }, sameLine);
  return getCart(workspaceId, cartId);
}

/**
 * Cart totals shown to the shopper are computed fresh from live catalog
 * prices on every read — never trusted from unitPriceSnapshot, which exists
 * only so the UI can show "price changed since you added this" banners.
 * The authoritative price is always resolved again at checkout time inside
 * orderService, exactly like every other entry point into order creation.
 */
function withComputedTotals(cart, testPrices = new Map(), optionIndex = new Map()) {
  const items = (cart.items || []).map((item) => {
    const listUnit = item.offer
      ? item.offer.priceAmount
      : testPrices.has(item.variantId)
        ? testPrices.get(item.variantId)
        : effectiveVariantPrice(item.variant, item.variant.product).priceAmount;
    // Priced custom fields (catalog/customFieldPricing.js), as the order will charge them.
    const fieldsDelta = customFieldsDelta(item.variant && item.variant.product && item.variant.product.customFields, item.customizations);
    // Menu options, at their current prices (catalog/menuOptions.js).
    const options = menuOptions.priceFromIndex(item.selectedOptions, optionIndex);
    const extras = fieldsDelta + options.delta;
    const currentUnitPrice = extras ? Number(listUnit) + extras : listUnit;
    return {
      id: item.id,
      variantId: item.variantId,
      offerId: item.offerId,
      quantity: item.quantity,
      unitPriceSnapshot: item.unitPriceSnapshot,
      currentUnitPrice,
      // What of it is priced extras: a fixed bundle price does not cover them.
      extrasAmount: extras,
      priceChanged: Number(currentUnitPrice) !== Number(item.unitPriceSnapshot),
      lineTotal: Number(currentUnitPrice) * item.quantity,
      variant: item.variant ? toPublicVariant(item.variant) : null,
      // So no page reads the catalogue to name what the cart holds.
      product: item.variant && item.variant.product ? toLineProduct(item.variant.product, item.variant) : null,
      isOrderBump: item.isOrderBump,
      // The shopper's answers, labels included; photos by upload id only.
      customizations: item.customizations || null,
      // The menu options picked, with current names and prices; null when none.
      options: options.snapshot,
      selectedOptions: item.selectedOptions || null,
    };
  });
  const subtotal = items.reduce((sum, i) => sum + i.lineTotal, 0);
  return {
    id: cart.id,
    guestToken: cart.guestToken,
    currency: cart.currency,
    status: cart.status,
    items,
    subtotal,
  };
}

async function addItem(workspaceId, cartId, { variantId, offerId, quantity, customizations, options, visitorId, comboId, comboSelection }) {
  if (comboId) return addCombo(workspaceId, cartId, { comboId, comboSelection, quantity });
  // A draft or archived product isn't for sale, even if its variant row is active.
  const variant = await db.ProductVariant.findOne({
    where: { id: variantId, workspaceId, status: 'active' },
    include: [{ model: db.Product, as: 'product', where: { status: 'active' }, attributes: ['id', 'customFields', 'pageSettings'] }],
  });
  if (!variant) throw new NotFoundError('ProductVariant');
  require('../catalog/sampleProducts').assertNotSample(variant.product);

  // Checked against the product's fields as the shopper adds it; checked again
  // at checkout. A photo must be this visitor's, or already in this cart.
  const snapshot = await resolveCustomizations(variant.product, customizations, {
    workspaceId,
    visitorId,
    cartId,
    enforceRequired: true,
  });

  // Menu options: checked against the product's menu now (required groups included), and again at checkout.
  const picked = await menuOptions.resolveSelection(workspaceId, variant.productId, options, { enforceRequired: true });

  // The cart is priced for whoever last added to it (catalog/productTests.js).
  if (visitorId) await db.Cart.update({ visitorId }, { where: { id: cartId, workspaceId } });
  const testPrice = offerId ? undefined : (await productTests.visitorPrices(workspaceId, [variantId], visitorId)).get(variantId);
  let unitPrice = testPrice !== undefined ? testPrice : variant.priceAmount;
  if (offerId) {
    const offer = await db.Offer.findOne({ where: { id: offerId, workspaceId, productId: variant.productId, status: 'active' } });
    if (!offer) throw new NotFoundError('Offer');
    unitPrice = offer.priceAmount;
  }
  const fieldsDelta = customFieldsDelta(variant.product.customFields, snapshot);
  if (fieldsDelta) unitPrice = Number(unitPrice) + fieldsDelta;
  if (picked.deltaPerUnit) unitPrice = Number(unitPrice) + picked.deltaPerUnit;

  // The same product with different answers ("Ahmed" / "Sara" engraved) is a
  // line of its own; only identical ones add up.
  const sameLine = (line) =>
    line.variantId === variantId &&
    (line.offerId || null) === (offerId || null) &&
    !line.comboId &&
    sameCustomizations(line.customizations, snapshot) &&
    menuOptions.sameSelection(line.selectedOptions, picked.input);
  const existing = (await db.CartItem.findAll({ where: { cartId } })).find(sameLine);
  // The product's maximum per order (catalog/purchaseLimits.js).
  await require('../catalog/purchaseLimits').assertCartMax(workspaceId, cartId, variantId, (existing ? existing.quantity : 0) + quantity, existing ? existing.id : null, offerId || null);
  // No more than the store can sell (inventory/sellable.js).
  await require('../inventory/sellable').assertCartStock(workspaceId, cartId, { variantId, offerId: offerId || null, quantity: (existing ? existing.quantity : 0) + quantity }, existing ? existing.id : null);
  await putLine(
    cartId,
    { variantId, offerId: offerId || null, quantity, unitPriceSnapshot: unitPrice, customizations: snapshot, selectedOptions: picked.input },
    sameLine
  );
  await bindUploadsToCart(snapshot, cartId);

  return getCart(workspaceId, cartId);
}

async function updateItemQuantity(workspaceId, cartId, itemId, quantity) {
  const item = await db.CartItem.findOne({ where: { id: itemId, cartId } });
  if (!item) throw new NotFoundError('CartItem');
  if (quantity <= 0) {
    await item.destroy();
  } else {
    // A combo's limits are its products', checked at checkout on each of them.
    if (!item.comboId) await require('../catalog/purchaseLimits').assertCartMax(workspaceId, cartId, item.variantId, quantity, item.id, item.offerId || null);
    // Only a raise is checked: stock may have run down since the line was added, and lowering it must always work.
    if (quantity > item.quantity) {
      const { variantId, offerId, comboId, comboSelection } = item;
      await require('../inventory/sellable').assertCartStock(workspaceId, cartId, { variantId, offerId, comboId, comboSelection, quantity }, item.id);
    }
    await item.update({ quantity });
  }
  return getCart(workspaceId, cartId);
}

async function removeItem(workspaceId, cartId, itemId) {
  const item = await db.CartItem.findOne({ where: { id: itemId, cartId } });
  if (!item) throw new NotFoundError('CartItem');
  await item.destroy();
  return getCart(workspaceId, cartId);
}

/** Used by the checkout endpoint to turn cart rows into orderService's item shape. */
async function toOrderItems(workspaceId, cartId) {
  const cart = await db.Cart.findOne({ where: { id: cartId, workspaceId, status: 'active' }, include: [{ model: db.CartItem, as: 'items' }] });
  if (!cart) throw cartNotFound();
  if (!cart.items || cart.items.length === 0) {
    throw new AppError('EMPTY_CART', 'Cart has no items', 422);
  }
  return {
    cart,
    items: cart.items.map((i) => ({
      variantId: i.variantId,
      offerId: i.offerId || undefined,
      quantity: i.quantity,
      // Re-checked against the product when the order is made.
      customizations: snapshotToInput(i.customizations),
      // Checked and priced again from the menu when the order is made.
      options: i.selectedOptions || undefined,
      // A whole combo: the checkout turns it into its components (combos/comboPricing.expandItems).
      comboId: i.comboId || undefined,
      comboSelection: i.comboSelection || undefined,
    })),
  };
}

/** The refusal for a cart that is not there to be ordered: never opened, or an order already. */
const cartNotFound = () => new AppError('CART_NOT_FOUND', 'No active cart found for this token', 404);

/**
 * Holds an open cart for the order being made from it, until that order
 * commits: the same cart sent from another tab waits here, then finds it
 * ordered. Not FOR UPDATE, which would stop at any line being added to it.
 */
async function takeForOrder(workspaceId, cartId, transaction) {
  const cart = await db.Cart.findOne({ where: { id: cartId, workspaceId }, attributes: ['id', 'status'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
  if (!cart || cart.status !== 'active') throw cartNotFound();
}

async function markConverted(workspaceId, cartId, orderId, transaction = null) {
  await db.Cart.update({ status: 'converted', convertedOrderId: orderId }, { where: { id: cartId, workspaceId, status: 'active' }, transaction });
}

module.exports = { getOrCreateCart, getCart, addItem, updateItemQuantity, removeItem, toOrderItems, takeForOrder, markConverted, cartNotFound, unavailableRefusal };
