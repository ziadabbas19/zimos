'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission, requireAnyPermission } = require('../../core/middleware/rbac');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');
const { PERMISSIONS } = require('../../core/security/permissions');
const { recordAudit } = require('../audit/auditService');
const rates = require('./exchangeRates');

// Mounted at /api/v1/workspaces/:workspaceId/exchange-rates while STORE_FEATURES
// names report_currencies; otherwise 404 FEATURE_UNAVAILABLE.
// Whoever reads the analytics reads the rates (the currency switch lists them);
// writing one is a store setting, as the store's currency is.
const router = Router({ mergeParams: true });
router.use(requireStoreFeature('report_currencies'));
router.use(authenticate, resolveTenant);

const params = Joi.object({ workspaceId: Joi.string().uuid().required() });
const oneRate = params.keys({
  currency: Joi.string()
    .pattern(/^[A-Z]{3}$/)
    .custom((code, helpers) => (rates.isRateCurrency(code) ? code : helpers.error('any.invalid')))
    .required()
    .messages({ 'any.invalid': 'Pick a currency counted in hundredths, as the store is' }),
});

const audit = (req, action, change) =>
  recordAudit({
    workspaceId: req.tenant.workspaceId,
    actorUserId: req.user.id,
    action: `exchange_rate.${action}`,
    entityType: 'Workspace',
    entityId: req.tenant.workspaceId,
    ...change,
    req,
  });

router.get(
  '/',
  requireAnyPermission(PERMISSIONS.ANALYTICS_VIEW, PERMISSIONS.WORKSPACE_MANAGE),
  validate({ params }),
  asyncHandler(async (req, res) => res.json(await rates.listRates(req.tenant.workspaceId)))
);

router.put(
  '/:currency',
  requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
  validate({
    params: oneRate,
    // The bounds of the member's own rate on the board (analytics/board/boardRoutes.js board-look).
    body: Joi.object({ rate: Joi.number().min(0.000001).max(1000000).precision(6).required() }),
  }),
  asyncHandler(async (req, res) => {
    const { before, after } = await rates.setRate(req.tenant.workspaceId, req.user.id, req.params.currency, req.body.rate);
    await audit(req, 'set', { before, after });
    res.status(before ? 200 : 201).json({ rate: after });
  })
);

router.delete(
  '/:currency',
  requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
  validate({ params: oneRate }),
  asyncHandler(async (req, res) => {
    const before = await rates.removeRate(req.tenant.workspaceId, req.params.currency);
    await audit(req, 'remove', { before });
    res.status(204).end();
  })
);

module.exports = { router };
