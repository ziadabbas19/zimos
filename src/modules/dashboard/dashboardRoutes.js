'use strict';
const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { recordAudit } = require('../audit/auditService');
const { forViewer } = require('../../core/utils/phoneMask');
const searchService = require('./searchService');
const setupGuideService = require('./setupGuideService');
const bootstrapService = require('./bootstrapService');
const { planFeaturesFor } = require('../billing/planFeatureGate');
const { AppError } = require('../../core/errors/AppError');
const homeShortcuts = require('./homeShortcuts');
const homePanels = require('./homePanels');

/**
 * Dashboard-wide helpers (SPEC §18.6): global search, the setup guide, the
 * member's sidebar shortcuts and their Home page row. Mounted at
 * /api/v1/workspaces/:workspaceId.
 *
 * Any active member may call these: search filters each group by the member's
 * own permissions, the guide shows only yes/no facts, and shortcuts belong to
 * the member. The guards sit on each route, not on the router, so this mount
 * adds nothing to the other /workspaces/:workspaceId routes.
 */
const router = Router({ mergeParams: true });
const member = [authenticate, resolveTenant];
const params = Joi.object({ workspaceId: Joi.string().uuid().required() });

const MAX_SHORTCUTS = 8;
// A dashboard route: "/orders", "/analytics/web" — never a full URL.
const route = Joi.string().max(100).pattern(/^\/[a-z0-9][a-z0-9\-/]*$/);

// The phone's bottom bar (homeShortcuts.js, MOBILE_NAV): the member's own, as
// their Home row below. Its slots come from the same catalogue, plus Home.
const mobileNavBody = async (tenant) => ({
  mobileNav: homeShortcuts.mobileNavFor(tenant, await planFeaturesFor(tenant.workspaceId)),
});

router.get(
  '/mobile-nav',
  ...member,
  validate({ params }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(await mobileNavBody(req.tenant));
  })
);

router.put(
  '/mobile-nav',
  authenticate,
  validate({
    params,
    body: Joi.object({
      shortcuts: Joi.array()
        .items(Joi.string().valid(...homeShortcuts.MOBILE_NAV_IDS))
        .max(homeShortcuts.MAX_MOBILE_NAV)
        .unique()
        .required(),
    }),
  }),
  resolveTenant,
  asyncHandler(async (req, res) => {
    const { membership, workspaceId } = req.tenant;
    const allowed = homeShortcuts.mobileNavAllowedIds(req.tenant, await planFeaturesFor(workspaceId));
    const refused = req.body.shortcuts.filter((id) => !allowed.includes(id));
    if (refused.length > 0) {
      throw new AppError('HOME_SHORTCUT_NOT_ALLOWED', 'One of these shortcuts is not available to you in this store', 403, { ids: refused });
    }
    await membership.update({ mobileNav: req.body.shortcuts });
    res.json(await mobileNavBody(req.tenant));
  })
);

// Back to the default bar.
router.delete(
  '/mobile-nav',
  ...member,
  validate({ params }),
  asyncHandler(async (req, res) => {
    const { membership } = req.tenant;
    if (membership.mobileNav !== null) await membership.update({ mobileNav: null });
    res.json(await mobileNavBody(req.tenant));
  })
);

router.get(
  '/search',
  ...member,
  validate({ params, query: Joi.object({ q: Joi.string().trim().max(100).allow('').default('') }) }),
  // Customers' phones are masked for roles without customers.reveal_sensitive, as in the orders list.
  asyncHandler(async (req, res) => res.json(forViewer(req, await searchService.search(req.tenant, req.query.q))))
);

// What the dashboard's frame reads on every page load, in one answer
// (bootstrapService). Any member; the parts a role may not read are null.
// The id is checked before the membership lookup, so a malformed one is a 422.
router.get(
  '/bootstrap',
  authenticate,
  validate({ params }),
  resolveTenant,
  asyncHandler(async (req, res) => {
    const bootstrap = await bootstrapService.bootstrap(req);
    // One member's own data: never kept by a shared cache, nor by the browser.
    res.set('Cache-Control', 'private, no-store');
    res.json({ bootstrap });
  })
);

router.get(
  '/setup-guide',
  ...member,
  validate({ params }),
  asyncHandler(async (req, res) => res.json(await setupGuideService.setupGuide(req.tenant.workspaceId)))
);

router.get(
  '/shortcuts',
  ...member,
  validate({ params }),
  asyncHandler(async (req, res) => res.json({ shortcuts: req.tenant.membership.navShortcuts || [] }))
);

router.put(
  '/shortcuts',
  ...member,
  validate({ params, body: Joi.object({ shortcuts: Joi.array().items(route).max(MAX_SHORTCUTS).unique().required() }) }),
  asyncHandler(async (req, res) => {
    const { membership, workspaceId } = req.tenant;
    const before = membership.navShortcuts || [];
    await membership.update({ navShortcuts: req.body.shortcuts });
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'membership.shortcuts_set',
      entityType: 'Membership',
      entityId: membership.id,
      before: { shortcuts: before },
      after: { shortcuts: req.body.shortcuts },
      req,
    });
    res.json({ shortcuts: membership.navShortcuts });
  })
);

// The Home page's row (homeShortcuts.js). No route names a member or takes one:
// req.tenant.membership is the caller's own in this store, so nobody can read
// or change anyone else's row. The id is checked before the membership lookup,
// so a malformed one is a 422, as on the bootstrap.
const homeShortcutsBody = async (tenant) => ({
  homeShortcuts: homeShortcuts.forMember(tenant, await planFeaturesFor(tenant.workspaceId)),
});

router.get(
  '/home-shortcuts',
  authenticate,
  validate({ params }),
  resolveTenant,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(await homeShortcutsBody(req.tenant));
  })
);

router.put(
  '/home-shortcuts',
  authenticate,
  validate({
    params,
    body: Joi.object({
      shortcuts: Joi.array()
        .items(Joi.string().valid(...homeShortcuts.HOME_SHORTCUT_IDS))
        .max(homeShortcuts.MAX_HOME_SHORTCUTS)
        .unique()
        .required(),
    }),
  }),
  resolveTenant,
  asyncHandler(async (req, res) => {
    const { membership, workspaceId } = req.tenant;
    const allowed = homeShortcuts.allowedIds(req.tenant, await planFeaturesFor(workspaceId));
    const refused = req.body.shortcuts.filter((id) => !allowed.includes(id));
    if (refused.length > 0) {
      throw new AppError('HOME_SHORTCUT_NOT_ALLOWED', 'One of these shortcuts is not available to you in this store', 403, { ids: refused });
    }
    const before = membership.homeShortcuts;
    await membership.update({ homeShortcuts: req.body.shortcuts });
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'membership.home_shortcuts_set',
      entityType: 'Membership',
      entityId: membership.id,
      before: { shortcuts: before },
      after: { shortcuts: req.body.shortcuts },
      req,
    });
    res.json(await homeShortcutsBody(req.tenant));
  })
);

// Back to the default row: nothing stored, so the member follows it from here on.
router.delete(
  '/home-shortcuts',
  authenticate,
  validate({ params }),
  resolveTenant,
  asyncHandler(async (req, res) => {
    const { membership, workspaceId } = req.tenant;
    const before = membership.homeShortcuts;
    if (before !== null) {
      await membership.update({ homeShortcuts: null });
      await recordAudit({
        workspaceId,
        actorUserId: req.user.id,
        action: 'membership.home_shortcuts_reset',
        entityType: 'Membership',
        entityId: membership.id,
        before: { shortcuts: before },
        after: { shortcuts: null },
        req,
      });
    }
    res.json(await homeShortcutsBody(req.tenant));
  })
);

// The Home page's tables (homePanels.js): the member's own, as the row above.
router.get(
  '/home-panels',
  ...member,
  validate({ params }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ homePanels: homePanels.homePanelsFor(req.tenant) });
  })
);

router.put(
  '/home-panels',
  authenticate,
  validate({
    params,
    body: Joi.object({
      shortcuts: Joi.array()
        .items(Joi.string().valid(...homePanels.HOME_PANEL_IDS))
        .max(homePanels.MAX_HOME_PANELS)
        .unique()
        .required(),
    }),
  }),
  resolveTenant,
  asyncHandler(async (req, res) => {
    const allowed = homePanels.allowedPanels(req.tenant);
    const refused = req.body.shortcuts.filter((id) => !allowed.includes(id));
    if (refused.length > 0) {
      throw new AppError('HOME_PANEL_NOT_ALLOWED', 'One of these tables is not available to you in this store', 403, { ids: refused });
    }
    await req.tenant.membership.update({ homePanels: req.body.shortcuts });
    res.json({ homePanels: homePanels.homePanelsFor(req.tenant) });
  })
);

// Back to the default tables.
router.delete(
  '/home-panels',
  ...member,
  validate({ params }),
  asyncHandler(async (req, res) => {
    const { membership } = req.tenant;
    if (membership.homePanels !== null) await membership.update({ homePanels: null });
    res.json({ homePanels: homePanels.homePanelsFor(req.tenant) });
  })
);

module.exports = router;
