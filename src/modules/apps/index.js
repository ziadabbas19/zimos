'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const db = require('../../db/models');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission } = require('../../core/middleware/rbac');
const { requireStoreFeature, storeFeatureOn } = require('../../core/middleware/storeFeatures');
const { PERMISSIONS } = require('../../core/security/permissions');
const { NotFoundError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const { connectionsFor } = require('./appConnections');

/**
 * The app library (dashboard: Apps; STORE_FEATURES apps): everything a store
 * can connect or add, in one place.
 *
 * Two kinds of app stand there. A service outside Zimos (a courier, a
 * gateway, a pixel, a sheet) is connected or it is not: that is read from its
 * own tables (appConnections.js). A feature of Zimos itself (reviews, gift
 * cards, the till) is what this file keeps: the ones a store removed.
 *
 * settings.apps = { removed: ['pos', …] }. Kept as what was REMOVED, so a
 * store that never opened the library has every feature as before, and a
 * feature added to Zimos later is there for everyone.
 *
 * Removing takes a feature's pages out of the menu; it deletes nothing, its
 * pages still open from a link, and adding it back finds everything as it was.
 * One that runs by a switch of its own (SWITCHES) is switched off with it:
 * shoppers must not go on earning points in a programme the merchant removed.
 * Adding it back does not switch it on: that is a decision about money.
 */

/** The features a store may remove. The dashboard's catalogue (pages/apps/appCatalog.ts) holds the same ids. */
const FEATURE_APPS = Object.freeze([
  'pos',
  'digital',
  'courses',
  'shoppable-images',
  'blog',
  'reviews',
  'questions',
  'size-charts',
  'stock-locations',
  'bundles',
  'combos',
  'cart-rewards',
  'order-bumps',
  'upsells',
  'cross-sell',
  'exit-popup',
  'social-proof',
  'newsletter',
  'referral-links',
  'product-feed',
  'gift-cards',
  'loyalty',
  'returns',
  'disputes',
  'settlements',
  'automations',
  'email-campaigns',
  'ai-studio',
  'visitors',
  'profit',
  'ad-spend',
]);

/**
 * The switches in workspaces.settings a feature runs by. Store credit is not
 * among loyalty's: it is money the store owes its customers, and stays spendable.
 */
const SWITCHES = Object.freeze({
  loyalty: ['loyalty', 'vip_tiers', 'customer_referrals'],
  returns: ['shopper_returns'],
});

const removedApps = (settings) => {
  const kept = settings && settings.apps && settings.apps.removed;
  return Array.isArray(kept) ? FEATURE_APPS.filter((id) => kept.includes(id)) : [];
};

/** The body of GET /apps, and the bootstrap's part. */
async function appsFor(workspaceId) {
  if (!storeFeatureOn('apps')) return null;
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'settings'] });
  return { removed: removedApps(workspace && workspace.settings) };
}

/** Adds or removes one feature. `stopped`: whether a switch of its own went off with it. */
async function setInstalled(workspaceId, appId, installed, req) {
  return db.sequelize.transaction(async (transaction) => {
    // Locked: settings is one JSON value, and two removals at once would each write back what the other had not seen.
    const workspace = await db.Workspace.findByPk(workspaceId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!workspace) throw new NotFoundError('Workspace');
    const settings = { ...(workspace.settings || {}) };
    const before = removedApps(settings);
    const removed = FEATURE_APPS.filter((id) => (id === appId ? !installed : before.includes(id)));
    let stopped = false;
    if (!installed) {
      for (const key of SWITCHES[appId] || []) {
        if (!settings[key] || !settings[key].enabled) continue;
        settings[key] = { ...settings[key], enabled: false };
        stopped = true;
      }
      if (appId === 'cart-rewards') {
        const [count] = await db.CartRewardSettings.update({ enabled: false }, { where: { workspaceId, enabled: true }, transaction });
        stopped = count > 0;
      }
    }
    if (removed.length > 0) settings.apps = { ...(settings.apps || {}), removed };
    else delete settings.apps;
    await workspace.update({ settings }, { transaction });
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: installed ? 'app.install' : 'app.remove',
      entityType: 'Workspace',
      entityId: workspaceId,
      before: { removed: before },
      after: { app: appId, removed, ...(stopped ? { switchedOff: true } : {}) },
      req,
      transaction,
    });
    return { removed, stopped };
  });
}

// Mounted at /api/v1/workspaces/:workspaceId/apps. Any member reads what is
// installed: the menu is drawn from it. Changing it is the store's manager's.
const router = Router({ mergeParams: true });
router.use(requireStoreFeature('apps'), authenticate, resolveTenant);
const params = Joi.object({ workspaceId: Joi.string().uuid().required() });

router.get(
  '/',
  validate({ params }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ apps: await appsFor(req.tenant.workspaceId) });
  })
);

router.get(
  '/connections',
  validate({ params }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(await connectionsFor(req.tenant));
  })
);

router.put(
  '/:appId',
  requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
  validate({
    params: params.keys({ appId: Joi.string().valid(...FEATURE_APPS).required() }),
    body: Joi.object({ installed: Joi.boolean().required() }),
  }),
  asyncHandler(async (req, res) => {
    const { removed, stopped } = await setInstalled(req.tenant.workspaceId, req.params.appId, req.body.installed, req);
    res.json({ apps: { removed }, stopped });
  })
);

module.exports = { router, appsFor, FEATURE_APPS };
