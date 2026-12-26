'use strict';
const asyncHandler = require('express-async-handler');
const service = require('./cartService');
const { readVisitorId } = require('../customerUploads/customerUploadService');
const { localizeProducts } = require('../translations/translations');
const { AppError } = require('../../core/errors/AppError');

/**
 * Cart identity travels via the X-Cart-Token header end to end (never a
 * body field or query param that could be forged more easily), and is
 * always looked up scoped to req.tenant.workspaceId — a guest token from
 * workspace A resolves to nothing in workspace B.
 */
function readToken(req) {
  return req.headers['x-cart-token'];
}

/** The cart with its products named in the shopper's language, as the product pages name them. */
async function localized(req, cart) {
  const names = new Map();
  for (const line of cart.items) {
    if (line.product) names.set(line.product.id, { id: line.product.id, name: line.product.name });
    for (const part of (line.combo && line.combo.items) || []) names.set(part.productId, { id: part.productId, name: part.productName });
  }
  if (names.size === 0) return cart;
  await localizeProducts(req, [...names.values()]);
  for (const line of cart.items) {
    if (line.product) line.product.name = names.get(line.product.id).name;
    for (const part of (line.combo && line.combo.items) || []) part.productName = names.get(part.productId).name;
  }
  return cart;
}

const getOrCreate = asyncHandler(async (req, res) => {
  const cart = await service.getOrCreateCart(req.tenant.workspaceId, readToken(req));
  const full = await service.getCart(req.tenant.workspaceId, cart.id);
  res.status(201).json(await localized(req, full));
});

const getCurrent = asyncHandler(async (req, res) => {
  const token = readToken(req);
  if (!token) throw new AppError('CART_TOKEN_REQUIRED', 'X-Cart-Token header is required', 400);
  const cart = await service.getOrCreateCart(req.tenant.workspaceId, token);
  res.json(await localized(req, await service.getCart(req.tenant.workspaceId, cart.id)));
});

const addItem = asyncHandler(async (req, res) => {
  const token = readToken(req);
  if (!token) throw new AppError('CART_TOKEN_REQUIRED', 'X-Cart-Token header is required', 400);
  const cart = await service.getOrCreateCart(req.tenant.workspaceId, token);
  // Photos in the answers must be this visitor's own uploads.
  const visitorId = req.headers['x-visitor-id'] ? readVisitorId(req) : null;
  res.status(201).json(await localized(req, await service.addItem(req.tenant.workspaceId, cart.id, { ...req.body, visitorId })));
});

const updateItem = asyncHandler(async (req, res) => {
  const token = readToken(req);
  if (!token) throw new AppError('CART_TOKEN_REQUIRED', 'X-Cart-Token header is required', 400);
  const cart = await service.getOrCreateCart(req.tenant.workspaceId, token);
  res.json(await localized(req, await service.updateItemQuantity(req.tenant.workspaceId, cart.id, req.params.itemId, req.body.quantity)));
});

const removeItem = asyncHandler(async (req, res) => {
  const token = readToken(req);
  if (!token) throw new AppError('CART_TOKEN_REQUIRED', 'X-Cart-Token header is required', 400);
  const cart = await service.getOrCreateCart(req.tenant.workspaceId, token);
  res.json(await localized(req, await service.removeItem(req.tenant.workspaceId, cart.id, req.params.itemId)));
});

module.exports = { getOrCreate, getCurrent, addItem, updateItem, removeItem };
