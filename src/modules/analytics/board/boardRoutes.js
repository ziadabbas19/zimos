'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/rbac');
const { requireStoreFeature } = require('../../../core/middleware/storeFeatures');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { recordAudit } = require('../../audit/auditService');
const { compareQuery } = require('../compareQuery');
const { BOARD_CARD_IDS, layoutFor } = require('./boardCards');
const { DIMENSIONS } = require('./dimensions');
const board = require('./boardReport');
const targets = require('./targets');

// Mounted by reportsRoutes at …/analytics/reports, behind analytics.view, while
// STORE_FEATURES names analytics_board; otherwise 404 FEATURE_UNAVAILABLE.
const router = Router({ mergeParams: true });
const gated = requireStoreFeature('analytics_board');
const params = Joi.object({ workspaceId: Joi.string().uuid().required() });
const range = { from: Joi.date().iso().optional(), to: Joi.date().iso().optional(), ...compareQuery };

router.get(
  '/board',
  gated,
  validate({ params, query: Joi.object(range) }),
  asyncHandler(async (req, res) => res.json({ report: await board.getBoardReport(req.tenant.workspaceId, req.query) }))
);

router.get(
  '/explore',
  gated,
  validate({
    params,
    query: Joi.object({
      ...range,
      by: Joi.string()
        .valid(...DIMENSIONS)
        .required(),
      limit: Joi.number().integer().min(1).max(200).optional(),
    }),
  }),
  asyncHandler(async (req, res) => res.json({ report: await board.getExploreReport(req.tenant.workspaceId, req.query) }))
);

// The member's own arrangement, as their Home row (dashboardRoutes): no route
// names a member, req.tenant.membership is the caller's own in this store.
const sendLayout = (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json({ layout: layoutFor(req.tenant.membership) });
};
router.get('/board-layout', gated, validate({ params }), sendLayout);
router.put(
  '/board-layout',
  gated,
  validate({
    params,
    body: Joi.object({
      cards: Joi.array()
        .items(Joi.string().valid(...BOARD_CARD_IDS))
        .max(BOARD_CARD_IDS.length)
        .unique()
        .required(),
    }),
  }),
  asyncHandler(async (req, res) => {
    await req.tenant.membership.update({ analyticsBoard: req.body.cards });
    sendLayout(req, res);
  })
);
// Back to the default board: nothing stored, so the member follows it from here on.
router.delete(
  '/board-layout',
  gated,
  validate({ params }),
  asyncHandler(async (req, res) => {
    if (req.tenant.membership.analyticsBoard !== null) await req.tenant.membership.update({ analyticsBoard: null });
    sendLayout(req, res);
  })
);

const target = Joi.number().integer().min(0).max(1e13).allow(null);
router.get(
  '/targets',
  gated,
  validate({ params }),
  asyncHandler(async (req, res) => res.json({ targets: await targets.getTargets(req.tenant.workspaceId) }))
);
router.put(
  '/targets',
  gated,
  requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
  validate({ params, body: Joi.object(Object.fromEntries(targets.TARGET_METRICS.map((metric) => [metric, target]))).min(1) }),
  asyncHandler(async (req, res) => {
    const { workspaceId } = req.tenant;
    const { before, after } = await targets.saveTargets(workspaceId, req.body);
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'workspace.analytics_targets_set',
      entityType: 'Workspace',
      entityId: workspaceId,
      before,
      after,
      req,
    });
    res.json({ targets: await targets.getTargets(workspaceId) });
  })
);

module.exports = router;
