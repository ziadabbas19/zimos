'use strict';

const Joi = require('joi');
const db = require('../../../db/models');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { AuthorizationError, ValidationError } = require('../../../core/errors/AppError');
const { requireCreationAllowed } = require('../../../core/middleware/subscriptionGuard');
const catalog = require('../../catalog/catalogService');
const catalogSchemas = require('../../catalog/catalogValidation');
const inventory = require('../../inventory/inventoryService');
const { recordAudit } = require('../../audit/auditService');
const { queueCopy } = require('../../catalog/importExport/productImages');
const { major, minor, price, uuid, pictureUrl, pass } = require('./shared');

/** The assistant's product tools: the dashboard's own services, in fewer words. */

const MAX_VARIANTS = 50;
const stockCount = () => Joi.number().integer().min(0).max(1000000);
const sku = () => Joi.string().trim().max(100).allow('');
const status = () => Joi.string().valid('draft', 'active');

const variantOut = (v) => ({
  variantId: v.id,
  options: v.optionValues || {},
  price: major(v.priceAmount),
  compareAtPrice: major(v.compareAtAmount),
  sku: v.sku || null,
  // What is left to sell, and what it is made of: update_variant writes the shelf, not what is left.
  stock: v.stockOnHand - v.reservedStock,
  onShelf: v.stockOnHand,
  reserved: v.reservedStock,
  status: v.status,
});

const productLine = (p) => {
  const variants = (p.variants || []).filter((v) => v.status === 'active');
  const prices = variants.map((v) => Number(v.priceAmount));
  return {
    productId: p.id,
    name: p.name,
    status: p.status,
    price: prices.length ? major(Math.min(...prices)) : null,
    ...(new Set(prices).size > 1 ? { highestPrice: major(Math.max(...prices)) } : {}),
    stock: variants.reduce((sum, v) => sum + v.stockOnHand - v.reservedStock, 0),
    onShelf: variants.reduce((sum, v) => sum + v.stockOnHand, 0),
    reserved: variants.reduce((sum, v) => sum + v.reservedStock, 0),
    variants: variants.length,
    pictures: (p.media || []).length,
  };
};

const productFull = (p) => ({
  ...productLine(p),
  slug: p.slug,
  description: p.description || '',
  tags: p.tags || [],
  options: (p.options || []).map((o) => ({ name: o.name, values: o.values || [] })),
  imageUrls: (p.media || []).map((m) => m && m.url).filter(Boolean),
  collections: (p.collections || []).map((c) => ({ collectionId: c.id, name: c.name })),
  variants: (p.variants || []).map(variantOut),
});

/** The dashboard's own rules have the last word on what a product may hold. */
function checked(schema, body) {
  const { error, value } = schema.validate(body, { abortEarly: false, stripUnknown: true });
  if (error) throw new ValidationError(error.details.map((d) => ({ field: d.path.join('.'), message: d.message })));
  return value;
}

/**
 * An address the product already has keeps all that is known of it: that it is
 * a video, its cover, its small copies. With the address alone the store takes
 * a video for a picture. A new address is only an address.
 */
const media = (urls, had) => {
  const known = new Map((Array.isArray(had) ? had : []).filter((m) => m && m.url).map((m) => [m.url, m]));
  return urls.map((url) => known.get(url) || { url });
};
const full = async (workspaceId, productId) => ({ product: productFull(await catalog.getProduct(workspaceId, productId)) });

/** Sets the count on the shelf, through the one path that writes a stock movement. */
async function setStock(workspaceId, variant, stock, req) {
  const before = variant.stockOnHand;
  if (stock === before) return;
  const updated = await inventory.adjustStock({
    workspaceId,
    variantId: variant.id,
    delta: stock - before,
    reason: `API key ${req.apiKey.keyPrefix}`,
    actorUserId: req.user.id,
  });
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'inventory.adjust',
    entityType: 'ProductVariant',
    entityId: variant.id,
    before: { stockOnHand: before },
    after: { stockOnHand: updated.stockOnHand, via: 'mcp' },
    req,
  });
}

async function createProduct({ workspaceId, args, req }) {
  await pass(req, requireCreationAllowed);
  const { price: amount, compareAtPrice, stock, sku: code, imageUrls, collectionIds, optionNames, variants, status: wanted, ...rest } = args;
  const many = variants && variants.length > 0;
  if (many) {
    const names = optionNames || [];
    const seen = new Set();
    variants.forEach((v, i) => {
      const missing = names.some((name) => !v.options[name]) || Object.keys(v.options).length !== names.length;
      const key = names.map((name) => v.options[name]).join('\u0000');
      if (missing || seen.has(key)) {
        throw new ValidationError([{ field: `variants.${i}.options`, message: missing ? `Give one value for each of: ${names.join(', ')}` : 'Two variants have the same options' }]);
      }
      seen.add(key);
    });
  }
  // Every collection is known before anything is written.
  const ids = [...new Set(collectionIds || [])];
  if (ids.length && (await db.Collection.count({ where: { workspaceId, id: ids } })) !== ids.length) {
    throw new ValidationError([{ field: 'collectionIds', message: 'No collection with one of these ids' }]);
  }

  const body = checked(catalogSchemas.product.body, {
    ...rest,
    media: media(imageUrls || []),
    // With variants, it goes on sale once all of them are there (below).
    status: many ? 'draft' : wanted,
    ...(many
      ? { options: optionNames.map((name) => ({ name, values: [...new Set(variants.map((v) => v.options[name]))] })) }
      : { variant: { priceAmount: minor(amount), compareAtAmount: minor(compareAtPrice), sku: code || null, stockOnHand: stock } }),
  });
  const { product } = await catalog.createProduct(workspaceId, body, req);
  if (many) {
    for (const v of variants) {
      const { stockOnHand, ...fields } = checked(catalogSchemas.variant.body, {
        optionValues: v.options,
        priceAmount: minor(v.price === undefined ? amount : v.price),
        compareAtAmount: minor(compareAtPrice),
        sku: v.sku || null,
        stockOnHand: v.stock,
      });
      const variant = await catalog.createVariant(workspaceId, product.id, fields, req);
      if (stockOnHand) {
        await inventory.restock({ workspaceId, variantId: variant.id, quantity: stockOnHand, reason: 'Initial stock at variant creation', actorUserId: req.user.id });
      }
    }
  }
  for (const id of ids) await catalog.addProductToCollection(workspaceId, product.id, id, req);
  if (many && wanted === 'active') await catalog.updateProduct(workspaceId, product.id, { status: 'active' }, req);
  // Pictures given from another site are copied into the store's own library, in the background.
  await queueCopy(product, req.user.id);
  return full(workspaceId, product.id);
}

async function updateProduct({ workspaceId, args, req }) {
  const { productId, imageUrls, ...fields } = args;
  const had = imageUrls ? (await catalog.getProduct(workspaceId, productId)).media : null;
  const product = await catalog.updateProduct(
    workspaceId,
    productId,
    checked(catalogSchemas.productUpdate.body, { ...fields, ...(imageUrls ? { media: media(imageUrls, had) } : {}) }),
    req
  );
  if (imageUrls) await queueCopy(product, req.user.id);
  return full(workspaceId, productId);
}

async function updateVariant({ workspaceId, args, req }) {
  const { variantId, price: amount, compareAtPrice, sku: code, stock } = args;
  if (stock !== undefined && !req.tenant.hasPermission(PERMISSIONS.INVENTORY_MANAGE)) throw new AuthorizationError(`Missing required permission: ${PERMISSIONS.INVENTORY_MANAGE}`);
  let variant = await catalog.getVariant(workspaceId, variantId);
  const fields = {
    ...(amount !== undefined ? { priceAmount: minor(amount) } : {}),
    ...(compareAtPrice !== undefined ? { compareAtAmount: minor(compareAtPrice) } : {}),
    ...(code !== undefined ? { sku: code || null } : {}),
  };
  if (Object.keys(fields).length) variant = await catalog.updateVariant(workspaceId, variantId, checked(catalogSchemas.variantUpdate.body, fields), req);
  if (stock !== undefined) await setStock(workspaceId, variant, stock, req);
  return { productId: variant.productId, variant: variantOut(await catalog.getVariant(workspaceId, variantId)) };
}

module.exports = [
  {
    name: 'list_products',
    title: 'List products',
    description: 'The products of the store, a page at a time: name, status, price, stock. Archived ones only when asked for.',
    scope: 'products:read',
    permission: PERMISSIONS.PRODUCTS_VIEW,
    readOnly: true,
    input: Joi.object({
      search: Joi.string().trim().max(100).description('Part of the name'),
      status: Joi.string().valid('active', 'draft', 'archived').description('Leave out for active and draft'),
      stock: Joi.string().valid('in', 'out').description('Only what can, or cannot, still be sold'),
      collectionId: uuid(),
      limit: Joi.number().integer().min(1).max(50).default(20),
      cursor: uuid().description('nextCursor of the page before'),
    }),
    run: async ({ workspaceId, args: { search, status: only, ...rest } }) => {
      const { products, nextCursor } = await catalog.listProducts(workspaceId, { ...rest, q: search, status: only || 'active,draft' });
      return { products: products.map(productLine), nextCursor };
    },
  },
  {
    name: 'get_product',
    title: 'Read a product',
    description: 'One product in full: description, pictures, collections and every variant with its price and stock.',
    scope: 'products:read',
    permission: PERMISSIONS.PRODUCTS_VIEW,
    readOnly: true,
    input: Joi.object({ productId: uuid().required() }),
    run: ({ workspaceId, args }) => full(workspaceId, args.productId),
  },
  {
    name: 'create_product',
    title: 'Add a product',
    description:
      'Adds a product. It starts as a draft unless status is "active", which puts it on sale at once: ask first. For sizes or colours give optionNames and one entry in variants per combination; otherwise price, stock and sku are the product\'s own. Never make up a price or a stock count.',
    scope: 'products:create',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    input: Joi.object({
      name: Joi.string().trim().min(1).max(300).required(),
      description: Joi.string().allow('').max(20000).description('Plain text or simple HTML'),
      price: price().required().description('In the store\'s currency, e.g. 150 or 99.50'),
      compareAtPrice: price().description('The price before the discount, shown struck through'),
      stock: stockCount().default(0),
      sku: sku(),
      status: status().default('draft'),
      imageUrls: Joi.array().items(pictureUrl()).max(20).description('Public addresses; the first is the main picture. They are copied into the store'),
      collectionIds: Joi.array().items(uuid()).max(20),
      tags: Joi.array().items(Joi.string().trim().max(100)).max(50),
      optionNames: Joi.array().items(Joi.string().trim().min(1).max(100)).unique().max(3).description('e.g. ["Size", "Colour"]'),
      variants: Joi.array()
        .items(
          Joi.object({
            options: Joi.object().pattern(Joi.string().max(100), Joi.string().trim().min(1).max(100)).required().description('One value per option name, e.g. {"Size": "M"}'),
            price: price().description('Leave out for the product\'s price'),
            stock: stockCount().default(0),
            sku: sku(),
          })
        )
        .max(MAX_VARIANTS),
    }).and('optionNames', 'variants'),
    run: createProduct,
  },
  {
    name: 'update_product',
    title: 'Edit a product',
    description:
      'Changes a product\'s name, description, status, tags, search details or pictures. Only what is sent changes, and shoppers see it at once when the product is on sale. imageUrls replaces all the pictures and videos: send back every address to keep. Prices and stock are on the variants: update_variant.',
    scope: 'products:update',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    destructive: true,
    input: Joi.object({
      productId: uuid().required(),
      name: Joi.string().trim().min(1).max(300),
      description: Joi.string().allow('').max(20000),
      status: status().description('"active" puts it on sale, "draft" takes it off'),
      tags: Joi.array().items(Joi.string().trim().max(100)).max(50),
      imageUrls: Joi.array().items(pictureUrl()).max(20),
      seo: Joi.object({ title: Joi.string().trim().max(120).allow(''), description: Joi.string().trim().max(320).allow('') }),
    }).min(2),
    run: updateProduct,
  },
  {
    name: 'update_variant',
    title: 'Set a price or stock',
    description: 'Sets a variant\'s price, price before discount, SKU or stock count. A product with no options has one variant: get_product gives its id. It changes on the store at once.',
    scope: 'products:update',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    destructive: true,
    input: Joi.object({
      variantId: uuid().required(),
      price: price(),
      compareAtPrice: price().allow(null).description('null removes it'),
      sku: sku(),
      stock: stockCount().description('The new count on the shelf (`onShelf` in what you read, not `stock`, which leaves out what orders hold), not a difference'),
    }).min(2),
    run: updateVariant,
  },
  {
    name: 'list_collections',
    title: 'List collections',
    description: 'The store\'s collections (categories) with how many products each holds.',
    scope: 'categories:read',
    permission: PERMISSIONS.PRODUCTS_VIEW,
    readOnly: true,
    input: Joi.object({}),
    run: async ({ workspaceId }) => ({
      collections: (await catalog.listCollections(workspaceId)).map((row) => {
        const c = typeof row.toJSON === 'function' ? row.toJSON() : row;
        return { collectionId: c.id, name: c.name, slug: c.slug, parentId: c.parentId || null, hidden: Boolean(c.hidden), ...(c.productCount !== undefined ? { products: Number(c.productCount) } : {}) };
      }),
    }),
  },
  {
    name: 'create_collection',
    title: 'Add a collection',
    description: 'Adds a collection (category) for products to go in.',
    scope: 'categories:create',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    input: Joi.object({
      name: Joi.string().trim().min(1).max(200).required(),
      description: Joi.string().allow('').max(5000),
      parentId: uuid(),
      imageUrl: pictureUrl(),
    }),
    run: async ({ workspaceId, args, req }) => {
      const c = await catalog.createCollection(workspaceId, checked(catalogSchemas.collection.body, args), req);
      return { collection: { collectionId: c.id, name: c.name, slug: c.slug } };
    },
  },
  {
    name: 'add_to_collection',
    title: 'Put a product in a collection',
    description: 'Puts a product in a collection. The collections it is already in stay.',
    scope: 'products:update',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    input: Joi.object({ productId: uuid().required(), collectionId: uuid().required() }),
    run: async ({ workspaceId, args, req }) => {
      await catalog.addProductToCollection(workspaceId, args.productId, args.collectionId, req);
      return { added: true };
    },
  },
];
