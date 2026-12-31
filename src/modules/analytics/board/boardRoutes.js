'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/rbac');
const { requireStoreFeature } = require('../../../core/middleware/storeFeatures');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { AuthorizationError } = require('../../../core/errors/AppError');
const { recordAudit } = require('../../audit/auditService');
const { compareQuery } = require('../compareQuery');
const { CARD_SIZES, MAX_BOARD, MAX_SECTIONS, isSection, isBoardEntry, lookOf, layoutFor } = require('./boardCards');
const { DIMENSIONS } = require('./dimensions');
const board = require('./boardReport');
const targets = require('./targets');
const annotations = require('./annotations');
const { LIST_REPORTS, neededPermission, getListReport } = require('./listReports');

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
  asyncHandler(async (req, res) => {
    const money = req.tenant.hasPermission(PERMISSIONS.FINANCIAL_REPORTS_VIEW);
    res.json({ report: await board.getBoardReport(req.tenant.workspaceId, req.query, { money }) });
  })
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

// The reports that are a list of their own (listReports.js). Analytics is open to
// roles that may not see customers, orders or costs: those reports ask for more.
router.get(
  '/list/:name',
  gated,
  validate({
    params: params.keys({
      name: Joi.string()
        .valid(...LIST_REPORTS)
        .required(),
    }),
    query: Joi.object({ from: range.from, to: range.to }),
  }),
  asyncHandler(async (req, res) => {
    const needs = neededPermission(req.params.name);
    if (needs && !req.tenant.hasPermission(needs)) throw new AuthorizationError();
    res.json({ report: await getListReport(req.tenant.workspaceId, req.params.name, req.query, { reveal: req.tenant.hasPermission(PERMISSIONS.CUSTOMERS_REVEAL_SENSITIVE) }) });
  })
);

// The member's own arrangement, as their Home row (dashboardRoutes): no route
// names a member, req.tenant.membership is the caller's own in this store.
const sendLayout = (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json({ layout: layoutFor(req.tenant.membership) });
};
router.get('/board-layout', gated, validate({ params }), sendLayout);
const boardEntry = Joi.string()
  .max(60)
  .custom((id, helpers) => (isBoardEntry(id) ? id : helpers.error('any.invalid')));
const sectionId = Joi.string().custom((id, helpers) => (isSection(id) ? id : helpers.error('any.invalid')));
router.put(
  '/board-layout',
  gated,
  validate({
    params,
    body: Joi.object({
      cards: Joi.array()
        .items(boardEntry)
        .max(MAX_BOARD)
        .unique()
        .required(),
      sizes: Joi.object().pattern(boardEntry, Joi.string().valid(...CARD_SIZES)).max(MAX_BOARD),
      sections: Joi.object().pattern(sectionId, Joi.string().trim().min(1).max(60)).max(MAX_SECTIONS),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { membership } = req.tenant;
    const { cards, sizes, sections } = req.body;
    // A page from before the widths and the sections sends neither: what is stored of them stays.
    const before = membership.analyticsBoardLook || {};
    const look = lookOf(cards, { sizes: sizes || before.sizes, sections: sections || before.sections });
    await membership.update({ analyticsBoard: cards, analyticsBoardLook: { ...before, ...look } });
    sendLayout(req, res);
  })
);
// Back to the default board: nothing stored, so the member follows it from here on.
router.delete(
  '/board-layout',
  gated,
  validate({ params }),
  asyncHandler(async (req, res) => {
    const { membership } = req.tenant;
    const { sizes: _sizes, sections: _sections, ...rest } = membership.analyticsBoardLook || {};
    await membership.update({ analyticsBoard: null, analyticsBoardLook: Object.keys(rest).length > 0 ? rest : null });
    sendLayout(req, res);
  })
);

// How the board is read, apart from its cards: the currency its amounts are shown in
// (`rate`: how much of the store's currency one unit of it is worth; no rate is
// recorded on an order, so it is the member's own) and whether the insights are up.
router.put(
  '/board-look',
  gated,
  validate({
    params,
    body: Joi.object({
      money: Joi.object({
        currency: Joi.string()
          .pattern(/^[A-Z]{3}$/)
          .required(),
        rate: Joi.number().positive().min(0.000001).max(1000000).required(),
      }).allow(null),
      insights: Joi.boolean(),
    }).min(1),
  }),
  asyncHandler(async (req, res) => {
    const { membership } = req.tenant;
    await membership.update({ analyticsBoardLook: { ...(membership.analyticsBoardLook || {}), ...req.body } });
    sendLayout(req, res);
  })
);

// Notes on the store's timeline, and what the store did on a day. Whoever reads
// the analytics may write one, and change another's: they are the store's.
const day = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value, helpers) => (new Date(`${value}T00:00:00Z`).toJSON()?.startsWith(value) ? value : helpers.error('any.invalid')));
const annotation = Joi.object({
  title: Joi.string().trim().min(1).max(75).required(),
  description: Joi.string().trim().max(150).empty('').allow(null).default(null),
  category: Joi.string()
    .valid(...annotations.CATEGORIES)
    .default('other'),
  startsOn: day.required(),
  endsOn: day.empty('').allow(null).default(null),
});
const oneAnnotation = params.keys({ annotationId: Joi.string().uuid().required() });
const auditAnnotation = (req, action, id, change) =>
  recordAudit({
    workspaceId: req.tenant.workspaceId,
    actorUserId: req.user.id,
    action: `analytics_annotation.${action}`,
    entityType: 'AnalyticsAnnotation',
    entityId: id,
    ...change,
    req,
  });
router.get(
  '/annotations',
  gated,
  validate({ params, query: Joi.object({ from: range.from, to: range.to }) }),
  asyncHandler(async (req, res) => res.json(await annotations.listAnnotations(req.tenant.workspaceId, req.query)))
);
router.post(
  '/annotations',
  gated,
  validate({ params, body: annotation }),
  asyncHandler(async (req, res) => {
    const created = await annotations.createAnnotation(req.tenant.workspaceId, req.user.id, req.body);
    await auditAnnotation(req, 'create', created.id, { after: created });
    res.status(201).json({ annotation: created });
  })
);
router.put(
  '/annotations/:annotationId',
  gated,
  validate({ params: oneAnnotation, body: annotation }),
  asyncHandler(async (req, res) => {
    const { before, after } = await annotations.updateAnnotation(req.tenant.workspaceId, req.params.annotationId, req.body);
    await auditAnnotation(req, 'update', after.id, { before, after });
    res.json({ annotation: after });
  })
);
router.delete(
  '/annotations/:annotationId',
  gated,
  validate({ params: oneAnnotation }),
  asyncHandler(async (req, res) => {
    const before = await annotations.deleteAnnotation(req.tenant.workspaceId, req.params.annotationId);
    await auditAnnotation(req, 'delete', before.id, { before });
    res.status(204).end();
  })
);

// The reports this member keeps at the top of the list. The page owns the list
// (a report there may be the explorer's or another page), so an id is held to a
// shape here, and one the page no longer knows is simply not shown.
const sendPins = (req, res) => {
  const { analyticsPins } = req.tenant.membership;
  res.set('Cache-Control', 'private, no-store');
  res.json({ pins: Array.isArray(analyticsPins) ? analyticsPins : [] });
};
router.get('/pins', gated, validate({ params }), sendPins);
router.put(
  '/pins',
  gated,
  validate({
    params,
    body: Joi.object({
      pins: Joi.array()
        .items(Joi.string().pattern(/^[\w:/.-]{1,80}$/))
        .max(30)
        .unique()
        .required(),
    }),
  }),
  asyncHandler(async (req, res) => {
    await req.tenant.membership.update({ analyticsPins: req.body.pins.length > 0 ? req.body.pins : null });
    sendPins(req, res);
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
