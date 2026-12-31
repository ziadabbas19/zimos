'use strict';

const { Router } = require('express');
const validate = require('../../core/middleware/validate');
const { requirePermission } = require('../../core/middleware/rbac');
const { requireLive } = require('../../core/middleware/subscriptionGuard');
const { PERMISSIONS } = require('../../core/security/permissions');
const { AuthorizationError } = require('../../core/errors/AppError');
const env = require('../../config/env');
const { authenticateApiKey, apiKeyLimiter, feedLimiter, requireScope } = require('../apiKeys/apiKeyAuth');
const controller = require('./publicOrderController');
const schemas = require('./publicOrderValidation');

// Mounted at /api/v1/public. Authenticated by a workspace API key
// (modules/apiKeys), not a staff session: the key names the workspace, so
// no route here takes a workspace id. Each route checks the same permission
// its dashboard twin does; apiKeyAuth makes that check honour the key's
// scopes as well as its creator's role. Documented in docs/public-api.md.
const router = Router();
router.use(authenticateApiKey, apiKeyLimiter);
// A key an AI assistant connected with opens /mcp and nothing else (mcp/mcpAccess.js): the tools there leave out
// the customer's name, phone and address, and an order read here has them all.
router.use((req, res, next) => next(req.apiKey.scopes.includes('mcp') ? new AuthorizationError('This key works with the MCP address only') : undefined));

const read = requirePermission(PERMISSIONS.ORDERS_VIEW);
const manage = requirePermission(PERMISSIONS.ORDERS_MANAGE);

router.get('/me', controller.me);

// The scope by name as well: orders.manage alone does not tell an update from a cancel.
const update = requireScope('orders:update', 'orders:write');
// Reading any order of the store. Every order scope but orders:pos_status
// may: a till's key reads the accepted orders through its feed, nothing more.
const readOrders = requireScope('orders:read', 'orders:write', 'orders:create', 'orders:update', 'orders:delete');
// The accepted-orders feed and its receipts, named outright (not "any scope
// that grants orders.view").
const feedScope = requireScope('orders:read', 'orders:write', 'orders:pos_status');

router.get('/orders', readOrders, controller.listAliases, validate(schemas.list), read, controller.list);

// Tills and kitchens behind a local network (PUBLIC_API_ACK_ENABLED): the
// accepted orders this key has not acknowledged, its receipts, and the
// order's status in the till. Off, `next('route')` lets each path answer
// exactly as it did before these routes existed. Before '/orders/:orderId'.
const ackOn = (req, res, next) => (env.publicApi.ack === true ? next() : next('route'));
router.get('/orders/accepted', ackOn, feedScope, feedLimiter, validate(schemas.accepted), read, controller.accepted);
router.post('/orders/ack', ackOn, feedScope, validate(schemas.ack), read, controller.ack);
router.post('/orders/:orderId/ack', ackOn, feedScope, validate(schemas.get), read, controller.ackOne);
// The scope by name: a note in the till is not an order update, and orders:write does not grant it.
// orders.view is enough of the creator's role: the status is a note, never the order's stage.
router.put('/orders/:orderId/pos-status', ackOn, requireScope('orders:pos_status'), validate(schemas.posStatus), read, controller.posStatus);
// Before '/orders/:orderId', or "by-number" would be read as an order id.
router.get('/orders/by-number/:orderNumber', readOrders, validate(schemas.byNumber), read, controller.getByNumber);
router.get('/orders/:orderId', readOrders, validate(schemas.get), read, controller.get);
router.get('/orders/:orderId/shipments', readOrders, validate(schemas.get), read, controller.listShipments);

router.post(
  '/orders/:orderId/confirmation',
  validate(schemas.confirmation),
  update,
  requirePermission(PERMISSIONS.ORDERS_CONFIRM),
  controller.confirmation
);
router.post('/orders/:orderId/cancel', requireScope('orders:delete', 'orders:write'), validate(schemas.cancel), manage, controller.cancel);
router.post('/orders/:orderId/shipments', update, validate(schemas.createShipment), manage, requireLive, controller.createShipment);
router.patch('/orders/:orderId/shipments/:shipmentId', update, validate(schemas.updateShipment), manage, controller.updateShipment);
router.post('/orders/:orderId/cod-collected', update, validate(schemas.get), manage, controller.codCollected);

// Products, categories, customers, discounts, shipping areas, webhooks, and
// creating orders / notes / tracking (SPEC §16.2).
router.use(require('./publicResourceRoutes'));

module.exports = router;
