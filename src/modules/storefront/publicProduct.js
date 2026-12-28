'use strict';

const db = require('../../db/models');
const { resolvePageSettings, resolveCms, effectiveVariantPrice } = require('../catalog/productPage');
const { inOrder } = require('../catalog/variantOrder');

/**
 * The shopper-facing shape of a product: only status='active' rows and only
 * public fields — no cost price, internal notes, or draft/archived items.
 * Shared by the storefront listing, product page and search.
 */

function toPublicVariant(variant, product) {
  // After a countdown offer ends the shopper sees (and pays) the full price.
  const price = effectiveVariantPrice(variant, product || variant.product);
  return {
    id: variant.id,
    sku: variant.sku,
    optionValues: variant.optionValues,
    priceAmount: price.priceAmount,
    compareAtAmount: price.compareAtAmount,
    currency: variant.currency,
    weightGrams: variant.weightGrams,
    // Its own picture, when the merchant gave it one (SPEC §7.2).
    imageUrl: variant.imageUrl || null,
    // Availability is exposed as a boolean, not exact counts, so shoppers
    // (and competitors) never see precise stock levels via the public API.
    inStock: variant.allowOverselling || variant.stockOnHand - variant.reservedStock > 0,
  };
}

/** The first picture of a product's media, by the storefront's own rule (its lib/product productImages): a full address, never a video. */
function firstPicture(media) {
  const list = Array.isArray(media) ? media : media && Array.isArray(media.images) ? media.images : [];
  for (const entry of list) {
    const mime = entry && typeof entry.mimeType === 'string' ? entry.mimeType : '';
    if (mime && !mime.startsWith('image/')) continue;
    const url = entry && typeof entry === 'object' ? entry.url || entry.src : entry;
    if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) return url.trim();
  }
  return null;
}

/** What a cart line shows of its product: its name, its page and the line's picture (the variant's own first). */
function toLineProduct(product, variant) {
  return { id: product.id, name: product.name, slug: product.slug, imageUrl: (variant && variant.imageUrl) || firstPicture(product.media) };
}

function toPublicOffer(offer) {
  return {
    id: offer.id,
    name: offer.name,
    pricingMode: offer.pricingMode,
    priceAmount: offer.priceAmount,
    currency: offer.currency,
    badge: offer.badge,
    isDefault: offer.isDefault,
    lines: (offer.lines || []).map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
  };
}

function toPublicProduct(product) {
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    productType: product.productType,
    media: product.media,
    tags: product.tags,
    seo: product.seo,
    variants: inOrder(product.variants).map((variant) => toPublicVariant(variant, product)),
    // How each option is drawn (buttons, dropdown, colour swatches, images).
    options: Array.isArray(product.options) ? product.options : [],
    priority: product.priority || 0,
    specialOfferText: product.specialOfferText || null,
    shippingMode: product.shippingMode,
    pageSettings: resolvePageSettings(product.pageSettings),
    cms: resolveCms(product.cms),
    offers: (product.offers || []).map(toPublicOffer),
    // The fields the shopper fills in when ordering; [] for most products.
    customFields: Array.isArray(product.customFields) ? product.customFields : [],
    // Menu options to pick on the product page (a card sends the shopper there instead of adding).
    // Absent when the row was loaded without publicAttributes().
    ...(typeof product.get === 'function' && product.get('hasOptionGroups') !== undefined
      ? { hasOptionGroups: Boolean(product.get('hasOptionGroups')) }
      : {}),
    // Paid every period or in installments (SPEC §18.1); null when sold once.
  };
}

/**
 * The product's columns plus `hasOptionGroups`: whether it has an active menu
 * option group with an active choice (catalog/menuOptions.js publicGroups).
 * An EXISTS in the same SELECT, so a list costs no query per product.
 */
const publicAttributes = () => ({
  include: [
    [
      db.sequelize.literal(
        'EXISTS (SELECT 1 FROM product_option_groups g JOIN product_option_choices c ON c.group_id = g.id AND c.active = true ' +
          'WHERE g.workspace_id = "Product"."workspace_id" AND g.product_id = "Product"."id" AND g.active = true)'
      ),
      'hasOptionGroups',
    ],
  ],
});

const publicInclude = () => [
  { model: db.ProductVariant, as: 'variants', where: { status: 'active' }, required: false },
  {
    model: db.Offer,
    as: 'offers',
    where: { status: 'active' },
    required: false,
    include: [{ model: db.OfferVariant, as: 'lines' }],
  },
];

/** Active products by id, in the order of `ids`, in their public shape. */
async function loadPublicProducts(workspaceId, ids) {
  if (ids.length === 0) return [];
  const rows = await db.Product.findAll({
    where: { id: ids, workspaceId, status: 'active' },
    attributes: publicAttributes(),
    include: publicInclude(),
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map(toPublicProduct);
}

module.exports = { toPublicVariant, toLineProduct, toPublicOffer, toPublicProduct, publicAttributes, publicInclude, loadPublicProducts };
