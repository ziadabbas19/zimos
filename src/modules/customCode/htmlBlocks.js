'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const db = require('../../db/models');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { resolvePublicWorkspace } = require('../../core/middleware/publicWorkspace');
const { requirePermission } = require('../../core/middleware/rbac');
const { PERMISSIONS } = require('../../core/security/permissions');
const { NotFoundError, ValidationError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const { cached } = require('../storefront/storefrontCache');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');

/*
 * HTML blocks (SPEC §8.2 "HTML code", §8.4). The merchant's own HTML and CSS,
 * placed on a store page or a funnel step as an `html_block` element.
 *
 * - The page tree never holds markup (pages/pageTree.js): the element only
 *   names its block (props.blockId), and the code is kept here, one row a
 *   block a store. A copied element names the same block.
 * - Writing it takes website.publish, like publishing: what is saved is live
 *   the moment it is saved, on every page that names the block. Every save is
 *   in the activity log (website.html_block_update), which also drops the
 *   store's cached pages (storefront/storefrontCache.js).
 * - The storefront draws the code in a sandboxed frame of its own (no
 *   same-origin): it cannot reach the store's page, its cookies or the
 *   dashboard that previews it.
 * - Off (STORE_FEATURES without html_blocks): the routes answer 404.
 */

const MAX_HTML = 100000;
const MAX_CSS = 50000;
const MAX_PER_STORE = 200;
const BLOCK_ID = Joi.string().pattern(/^[a-z0-9]{8,24}$/).required();

const view = (b) => ({ blockId: b.blockId, html: b.html, css: b.css, updatedAt: b.updatedAt || null });
const empty = (blockId) => ({ blockId, html: '', css: '', updatedAt: null });

// Mounted at /api/v1/workspaces/:workspaceId/html-blocks.
const staff = Router({ mergeParams: true });
staff.use(requireStoreFeature('html_blocks'));
staff.use(authenticate, resolveTenant);
const params = Joi.object({ workspaceId: Joi.string().uuid().required(), blockId: BLOCK_ID });

// A block nobody has written yet reads as empty, so a new element opens with empty boxes.
staff.get('/:blockId', requirePermission(PERMISSIONS.WEBSITE_EDIT), validate({ params }), asyncHandler(async (req, res) => {
  const b = await db.HtmlBlock.findOne({ where: { workspaceId: req.tenant.workspaceId, blockId: req.params.blockId } });
  res.json({ block: b ? view(b) : empty(req.params.blockId) });
}));

staff.put(
  '/:blockId',
  requirePermission(PERMISSIONS.WEBSITE_PUBLISH),
  validate({ params, body: Joi.object({ html: Joi.string().allow('').max(MAX_HTML).required(), css: Joi.string().allow('').max(MAX_CSS).default('') }) }),
  asyncHandler(async (req, res) => {
    const workspaceId = req.tenant.workspaceId;
    const { blockId } = req.params;
    const { html, css } = req.body;
    const existing = await db.HtmlBlock.findOne({ where: { workspaceId, blockId } });
    if (!existing && (await db.HtmlBlock.count({ where: { workspaceId } })) >= MAX_PER_STORE) {
      throw new ValidationError([{ field: 'blockId', message: `A store may keep ${MAX_PER_STORE} HTML blocks` }]);
    }
    const before = existing ? { html: existing.html.length, css: existing.css.length } : null;
    const b = existing
      ? await existing.update({ html, css, updatedBy: req.user.id })
      : await db.HtmlBlock.create({ workspaceId, blockId, html, css, updatedBy: req.user.id });
    // Only the sizes go in the log: the code itself stays in its own table.
    await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'website.html_block_update', entityType: 'HtmlBlock', entityId: b.id, before, after: { blockId, html: html.length, css: css.length }, req });
    res.json({ block: view(b) });
  })
);

// Mounted at /api/v1/store/:workspaceId/html-blocks — the storefront's html_block element reads here.
const store = Router({ mergeParams: true });
store.use(requireStoreFeature('html_blocks'));
store.get('/:blockId', resolvePublicWorkspace, validate({ params: Joi.object({ workspaceId: Joi.string().required(), blockId: BLOCK_ID }) }), asyncHandler(async (req, res) => {
  const workspaceId = req.publicWorkspace.id;
  const { blockId } = req.params;
  // Every view of the page asks: one read a store a minute, dropped by a save.
  const block = await cached(workspaceId, `html-block:${blockId}`, async () => {
    const b = await db.HtmlBlock.findOne({ where: { workspaceId, blockId }, attributes: ['blockId', 'html', 'css'] });
    return b && (b.html.trim() || b.css.trim()) ? { blockId: b.blockId, html: b.html, css: b.css } : null;
  });
  if (!block) throw new NotFoundError('HTML block');
  res.set('Cache-Control', 'public, max-age=30');
  res.json({ block });
}));

module.exports = { staff, store, MAX_HTML, MAX_CSS, MAX_PER_STORE };
