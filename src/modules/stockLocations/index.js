'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission } = require('../../core/middleware/rbac');
const { PERMISSIONS } = require('../../core/security/permissions');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');
const locations = require('./locationService');
const transfers = require('./transferService');

/*
 * Stock locations and transfers (locationStock.js has the rule, the services
 * the steps). Reads need inventory.view, changes inventory.manage, like the
 * rest of the stock. Off (STORE_FEATURES without stock_locations): 404, and
 * the store's stock behaves as before (the default holds everything).
 *
 *   /api/v1/workspaces/:workspaceId/stock-locations
 *   /api/v1/workspaces/:workspaceId/stock-transfers
 */

const uuid = Joi.string().uuid();
const ws = { workspaceId: uuid.required() };
const wid = (req) => req.tenant.workspaceId;
const view = requirePermission(PERMISSIONS.INVENTORY_VIEW);
const manage = requirePermission(PERMISSIONS.INVENTORY_MANAGE);
const units = Joi.number().integer().min(0).max(100000000);

const gate = (router) => {
  router.use(requireStoreFeature('stock_locations'));
  router.use(authenticate, resolveTenant);
  return router;
};

// ------------------------------------------------------------------ locations
const locationRouter = gate(Router({ mergeParams: true }));
const withLocation = Joi.object({ ...ws, locationId: uuid.required() });
const name = Joi.string().trim().min(1).max(100);
const address = Joi.string().trim().max(500).allow('', null);

locationRouter.get(
  '/',
  validate({ params: Joi.object(ws), query: Joi.object({ archived: Joi.boolean().default(false) }) }),
  view,
  asyncHandler(async (req, res) => res.json(await locations.list(wid(req), req.query)))
);
locationRouter.post(
  '/',
  validate({ params: Joi.object(ws), body: Joi.object({ name: name.required(), address }) }),
  manage,
  asyncHandler(async (req, res) => res.status(201).json(await locations.create(wid(req), req.body, req)))
);
locationRouter.get(
  '/products/:productId',
  validate({ params: Joi.object({ ...ws, productId: uuid.required() }) }),
  view,
  asyncHandler(async (req, res) => res.json(await locations.productStock(wid(req), req.params.productId)))
);
locationRouter.patch(
  '/:locationId',
  validate({ params: withLocation, body: Joi.object({ name, address }).min(1) }),
  manage,
  asyncHandler(async (req, res) => res.json(await locations.update(wid(req), req.params.locationId, req.body, req)))
);
locationRouter.post(
  '/:locationId/archive',
  validate({ params: withLocation }),
  manage,
  asyncHandler(async (req, res) => res.json(await locations.archive(wid(req), req.params.locationId, req)))
);
locationRouter.get(
  '/:locationId/stock',
  validate({
    params: withLocation,
    query: Joi.object({
      q: Joi.string().trim().max(100).allow(''),
      limit: Joi.number().integer().min(1).max(200).default(100),
      offset: Joi.number().integer().min(0).max(100000).default(0),
    }),
  }),
  view,
  asyncHandler(async (req, res) => res.json(await locations.stockAt(wid(req), req.params.locationId, req.query)))
);
locationRouter.put(
  '/:locationId/stock/:variantId',
  validate({ params: withLocation.keys({ variantId: uuid.required() }), body: Joi.object({ quantity: units.required() }) }),
  manage,
  asyncHandler(async (req, res) => res.json(await locations.setQuantity(wid(req), req.params.locationId, req.params.variantId, req.body.quantity, req)))
);

// ------------------------------------------------------------------ transfers
const transferRouter = gate(Router({ mergeParams: true }));
const withTransfer = Joi.object({ ...ws, transferId: uuid.required() });
const lines = Joi.array()
  .items(Joi.object({ variantId: uuid.required(), quantity: units.min(1).required() }))
  .min(1)
  .max(500)
  .unique('variantId');
const note = Joi.string().trim().max(500).allow('', null);

transferRouter.get(
  '/',
  validate({
    params: Joi.object(ws),
    query: Joi.object({
      status: Joi.string().valid('draft', 'in_transit', 'received', 'cancelled'),
      limit: Joi.number().integer().min(1).max(100).default(50),
      before: Joi.date().iso(),
    }),
  }),
  view,
  asyncHandler(async (req, res) => res.json(await transfers.list(wid(req), req.query)))
);
transferRouter.post(
  '/',
  validate({
    params: Joi.object(ws),
    body: Joi.object({ fromLocationId: uuid.required(), toLocationId: uuid.required(), note, items: lines.required() }),
  }),
  manage,
  asyncHandler(async (req, res) => res.status(201).json(await transfers.create(wid(req), req.body, req)))
);
transferRouter.get('/:transferId', validate({ params: withTransfer }), view, asyncHandler(async (req, res) => res.json(await transfers.get(wid(req), req.params.transferId))));
transferRouter.patch(
  '/:transferId',
  validate({ params: withTransfer, body: Joi.object({ fromLocationId: uuid, toLocationId: uuid, note, items: lines }).min(1) }),
  manage,
  asyncHandler(async (req, res) => res.json(await transfers.update(wid(req), req.params.transferId, req.body, req)))
);
transferRouter.post('/:transferId/send', validate({ params: withTransfer }), manage, asyncHandler(async (req, res) => res.json(await transfers.send(wid(req), req.params.transferId, req))));
transferRouter.post(
  '/:transferId/receive',
  validate({
    params: withTransfer,
    body: Joi.object({
      items: Joi.array()
        .items(Joi.object({ itemId: uuid.required(), quantityReceived: units.required() }))
        .max(500)
        .unique('itemId')
        .default([]),
    }),
  }),
  manage,
  asyncHandler(async (req, res) => res.json(await transfers.receive(wid(req), req.params.transferId, (req.body && req.body.items) || [], req)))
);
transferRouter.post('/:transferId/cancel', validate({ params: withTransfer }), manage, asyncHandler(async (req, res) => res.json(await transfers.cancel(wid(req), req.params.transferId, req))));

module.exports = { locationRouter, transferRouter, locations, transfers };
