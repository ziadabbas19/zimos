'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission } = require('../../core/middleware/rbac');
const { idempotent } = require('../../core/middleware/idempotency');
const { requireLive } = require('../../core/middleware/subscriptionGuard');
const { PERMISSIONS } = require('../../core/security/permissions');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');
const pos = require('./posService');

/*
 * The till (posService.js has the rules). Everything needs orders.manage, as
 * "Create order" does; a typed price or discount also discounts.manage. A
 * sale needs a live store, like any order staff create, and an
 * Idempotency-Key so a retried Charge rings up one sale. Off (STORE_FEATURES
 * without pos): 404.
 *
 *   /api/v1/workspaces/:workspaceId/pos
 */

const router = Router({ mergeParams: true });
router.use(requireStoreFeature('pos'));
router.use(authenticate, resolveTenant);

const uuid = Joi.string().uuid();
const ws = { workspaceId: uuid.required() };
const wid = (req) => req.tenant.workspaceId;
const manage = requirePermission(PERMISSIONS.ORDERS_MANAGE);
const money = Joi.number().integer().min(0).max(100000000);

const sale = (paymentRequired) =>
  Joi.object({
    locationId: uuid.required(),
    items: Joi.array()
      .items(Joi.object({ variantId: uuid.required(), quantity: Joi.number().integer().min(1).max(10000).required(), unitPriceAmount: money.allow(null) }))
      .min(1)
      .max(200)
      .unique('variantId')
      .required(),
    customer: Joi.object({ phone: Joi.string().trim().max(32).allow(''), fullName: Joi.string().trim().max(200).allow('', null) }).allow(null),
    discountCode: Joi.string().trim().max(100).allow('', null),
    discountAmount: money.allow(null),
    paymentMethod: paymentRequired ? Joi.string().valid('cash', 'card').required() : Joi.string().valid('cash', 'card'),
    // Cash only: what the customer handed over, for the change.
    cashReceivedAmount: Joi.when('paymentMethod', { is: 'cash', then: paymentRequired ? money.required() : money.allow(null), otherwise: Joi.any().strip() }),
    note: Joi.string().trim().max(2000).allow('', null),
  });

router.get('/locations', validate({ params: Joi.object(ws) }), manage, asyncHandler(async (req, res) => res.json(await pos.locations(wid(req)))));
router.get(
  '/products',
  validate({
    params: Joi.object(ws),
    query: Joi.object({ locationId: uuid.required(), q: Joi.string().trim().max(100).allow(''), limit: Joi.number().integer().min(1).max(100).default(30) }),
  }),
  manage,
  asyncHandler(async (req, res) => res.json(await pos.products(wid(req), req.query)))
);
router.post(
  '/sales/preview',
  validate({ params: Joi.object(ws), body: sale(false) }),
  manage,
  asyncHandler(async (req, res) => res.json({ preview: await pos.ringUp(wid(req), req.body, req, { preview: true }) }))
);
router.post(
  '/sales',
  validate({ params: Joi.object(ws), body: sale(true) }),
  manage,
  requireLive,
  idempotent('pos.sale', { answerFor: async (req, orderId) => ({ sale: await pos.getSale(wid(req), orderId) }) })(async (req, res) => res.status(201).json({ sale: await pos.ringUp(wid(req), req.body, req) }))
);
router.get(
  '/sales/:orderId',
  validate({ params: Joi.object({ ...ws, orderId: uuid.required() }) }),
  manage,
  asyncHandler(async (req, res) => res.json({ sale: await pos.getSale(wid(req), req.params.orderId) }))
);

module.exports = { router };
