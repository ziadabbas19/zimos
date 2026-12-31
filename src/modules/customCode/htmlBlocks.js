'use strict';

const crypto = require('crypto');
const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const db = require('../../db/models');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { resolvePublicWorkspace } = require('../../core/middleware/publicWorkspace');
const { requireAnyPermission } = require('../../core/middleware/rbac');
const { PERMISSIONS } = require('../../core/security/permissions');
const { isStorePreviewRequest } = require('../../core/security/storePreview');
const { AppError, ConflictError, NotFoundError, ValidationError } = require('../../core/errors/AppError');
const { cached } = require('../storefront/storefrontCache');
const { requireStoreFeature, storeFeatureOn } = require('../../core/middleware/storeFeatures');

/*
 * HTML blocks (SPEC §8.2 "HTML code", §8.4). The merchant's own HTML and CSS,
 * placed on a store page or a funnel step as an `html_block` element.
 *
 * - The page tree never holds markup (pages/pageTree.js): the element only
 *   names its block (props.blockId), and the code is kept here, one row a
 *   block a store.
 * - The code waits for Publish, like the page around it (migration 770).
 *   html_blocks holds it as it is being edited; the editor saves it there by
 *   itself, as it saves the page, and its preview draws it. Publishing a
 *   website or a funnel (stampForPublish) keeps the code of each block it
 *   names as a version of its own (html_block_versions, never edited after)
 *   and writes that version on the element in the revision's snapshot, so a
 *   shopper sees what was published and going back to an older revision
 *   brings back its code too.
 * - A copied element names a block of its own (props.blockId), and the one
 *   it was copied from (props.copyOf): saving the page it is on gives it a
 *   copy of that code (keepCopies), so editing one never changes the other.
 * - A block that no page, funnel or saved section names any more is removed
 *   at the next publish (dropUnused), a day after its last edit. Its
 *   published versions stay, for the revisions that name them.
 * - The storefront draws the code in a sandboxed frame of its own (no
 *   same-origin): it cannot reach the store's page, its cookies or the
 *   dashboard that previews it.
 * - Off (STORE_FEATURES without html_blocks): the routes answer 404.
 */

const MAX_HTML = 100000;
const MAX_CSS = 50000;
const MAX_PER_STORE = 200;
const BLOCK_ID_RE = /^[a-z0-9]{8,24}$/;
const VERSION_RE = /^[0-9a-f]{16}$/;
const BLOCK_ID = Joi.string().pattern(BLOCK_ID_RE).required();

const hasCode = (b) => Boolean(b && ((b.html || '').trim() || (b.css || '').trim()));
const versionOf = (html, css) => crypto.createHash('sha256').update(`${html}\0${css}`, 'utf8').digest('hex').slice(0, 16);

/** Every `html_block` element in a page tree, a funnel's steps or anything else that holds them. */
function eachBlock(value, visit) {
  if (Array.isArray(value)) {
    value.forEach((v) => eachBlock(v, visit));
  } else if (value && typeof value === 'object') {
    if (value.type === 'html_block' && value.props && typeof value.props === 'object') visit(value.props);
    Object.values(value).forEach((v) => eachBlock(v, visit));
  }
}

/** The block's code; one dropUnused removed, as it was then: an undo or a paste can bring its section back. */
async function codeOf(workspaceId, blockId, transaction) {
  const row = await db.HtmlBlock.findOne({ where: { workspaceId, blockId }, transaction });
  if (row) return { row, kept: true };
  return { row: await db.HtmlBlockVersion.findOne({ where: { workspaceId, blockId }, order: [['createdAt', 'DESC']], transaction }), kept: false };
}

/** The block's code as it is being edited; a copy not saved yet reads the block it was copied from. */
async function draftOf(workspaceId, blockId, copyOf, transaction) {
  const own = await codeOf(workspaceId, blockId, transaction);
  if (own.row || !copyOf || !BLOCK_ID_RE.test(copyOf) || copyOf === blockId) return { row: own.row, copied: Boolean(own.row) && !own.kept };
  const source = await codeOf(workspaceId, copyOf, transaction);
  return { row: source.row, copied: Boolean(source.row) };
}

/**
 * Gives each copied element its own copy of the code it was copied from, when
 * the page or funnel holding it is saved. A block that already has code, or a
 * store at its limit, is left as it is; with `whole` (a copy of the site) the
 * limit refuses, for a copy is never kept with sections missing.
 */
async function keepCopies(workspaceId, tree, { transaction, whole = false } = {}) {
  if (!storeFeatureOn('html_blocks')) return;
  const copies = [];
  eachBlock(tree, (props) => {
    const { blockId, copyOf } = props;
    if (typeof blockId === 'string' && BLOCK_ID_RE.test(blockId) && typeof copyOf === 'string' && BLOCK_ID_RE.test(copyOf) && blockId !== copyOf) {
      copies.push({ blockId, copyOf });
    }
  });
  for (const { blockId, copyOf } of copies) {
    if (await db.HtmlBlock.findOne({ where: { workspaceId, blockId }, attributes: ['id'], transaction })) continue;
    const source = (await codeOf(workspaceId, blockId, transaction)).row || (await codeOf(workspaceId, copyOf, transaction)).row;
    if (!source) continue;
    if ((await db.HtmlBlock.count({ where: { workspaceId }, transaction })) >= MAX_PER_STORE) {
      if (!whole) continue;
      throw new AppError('HTML_BLOCKS_LIMIT', `A store may keep ${MAX_PER_STORE} HTML blocks: this copy needs more. Delete a copy or a block first`, 409);
    }
    await db.HtmlBlock.create({ workspaceId, blockId, html: source.html, css: source.css, updatedBy: source.updatedBy }, { transaction });
  }
}

/**
 * What a publish sends live: a copy of `tree` in which every html_block names
 * the version of the code it goes live with (props.version), kept in
 * html_block_versions. A block with no code names none and shows nothing.
 * The draft itself is never changed, so the editor sees nothing new to publish.
 */
async function stampForPublish(workspaceId, tree, { transaction } = {}) {
  // Off, nothing is drawn and the tables may not be there yet.
  if (!storeFeatureOn('html_blocks')) return tree;
  let found = false;
  eachBlock(tree, () => {
    found = true;
  });
  if (!found) return tree;
  const out = JSON.parse(JSON.stringify(tree));
  await keepCopies(workspaceId, out, { transaction });
  const blocks = [];
  eachBlock(out, (props) => blocks.push(props));
  for (const props of blocks) {
    delete props.version;
    if (typeof props.blockId !== 'string' || !BLOCK_ID_RE.test(props.blockId)) continue;
    // One the store's limit left with no code of its own goes live as the editor shows it: with what it was copied from.
    const { row, copied } = await draftOf(workspaceId, props.blockId, props.copyOf, transaction);
    if (!hasCode(row)) continue;
    const version = versionOf(row.html, row.css);
    await db.HtmlBlockVersion.findOrCreate({
      where: { workspaceId, blockId: props.blockId, version },
      defaults: { html: row.html, css: row.css },
      transaction,
    });
    if (!copied && row.publishedVersion !== version) await row.update({ publishedVersion: version }, { transaction });
    props.version = version;
  }
  return out;
}

/**
 * Removes the code of blocks nothing names any more: no page (draft or live),
 * funnel step, split-test page, funnel map draft or saved section. Only a day
 * after their last edit, so a block typed into a page that is still being saved
 * is kept. The code itself stays as a version, which is where codeOf finds it again.
 */
async function dropUnused(workspaceId, { transaction } = {}) {
  if (!storeFeatureOn('html_blocks')) return;
  const names = (sql) => `position(b.block_id IN ${sql}) > 0`;
  const [unused] = await db.sequelize.query(
    `SELECT b.id, b.block_id AS "blockId", b.html, b.css FROM html_blocks b
      WHERE b.workspace_id = :workspaceId
        AND b.updated_at < NOW() - INTERVAL '1 day'
        AND NOT EXISTS (SELECT 1 FROM website_pages p WHERE p.workspace_id = b.workspace_id
                         AND (${names("coalesce(p.draft_data::text, '')")} OR ${names("coalesce(p.published_data::text, '')")}))
        AND NOT EXISTS (SELECT 1 FROM funnel_steps s WHERE s.workspace_id = b.workspace_id AND ${names("coalesce(s.builder_data::text, '')")})
        AND NOT EXISTS (SELECT 1 FROM experiments x WHERE x.workspace_id = b.workspace_id AND ${names("coalesce(x.variants::text, '')")})
        AND NOT EXISTS (SELECT 1 FROM funnels f WHERE f.workspace_id = b.workspace_id AND ${names("coalesce(f.draft_data::text, '')")})
        AND NOT EXISTS (SELECT 1 FROM saved_sections v WHERE v.workspace_id = b.workspace_id AND ${names("coalesce(v.tree::text, '')")})`,
    { replacements: { workspaceId }, transaction }
  );
  if (unused.length === 0) return;
  for (const { blockId, html, css } of unused.filter(hasCode)) {
    const where = { workspaceId, blockId, version: versionOf(html, css) };
    const [version, made] = await db.HtmlBlockVersion.findOrCreate({ where, defaults: { html, css }, transaction });
    // The newest is what codeOf takes: this one again, when the block had gone back to code it was live with before.
    if (!made) await db.HtmlBlockVersion.update({ createdAt: new Date() }, { where: { id: version.id }, transaction, silent: true });
  }
  await db.HtmlBlock.destroy({ where: { id: unused.map((b) => b.id) }, transaction });
}

const view = (blockId, row, copied) => ({
  blockId,
  html: row ? row.html : '',
  css: row ? row.css : '',
  updatedAt: row && !copied ? row.updatedAt || null : null,
  // Whether what is being edited is what shoppers see.
  live: Boolean(row && !copied && row.publishedVersion && row.publishedVersion === versionOf(row.html, row.css)),
  // Given back with the next save, which is refused over code changed since (as a page's draft, pages/draftVersion.js).
  version: versionOf(row ? row.html : '', row ? row.css : ''),
});

// Mounted at /api/v1/workspaces/:workspaceId/html-blocks. Website and funnel editors alike.
const staff = Router({ mergeParams: true });
staff.use(requireStoreFeature('html_blocks'));
staff.use(authenticate, resolveTenant);
const EDIT = requireAnyPermission(PERMISSIONS.WEBSITE_EDIT, PERMISSIONS.FUNNELS_MANAGE);
const params = Joi.object({ workspaceId: Joi.string().uuid().required(), blockId: BLOCK_ID });

// A block nobody has written yet reads as empty; a copy not saved yet, as the block it was copied from (?from=).
staff.get(
  '/:blockId',
  EDIT,
  validate({ params, query: Joi.object({ from: Joi.string().pattern(BLOCK_ID_RE).optional() }) }),
  asyncHandler(async (req, res) => {
    const { row, copied } = await draftOf(req.tenant.workspaceId, req.params.blockId, req.query.from);
    res.json({ block: view(req.params.blockId, row, copied) });
  })
);

// The editor's save, by itself as the merchant types: a draft, never seen by a shopper until Publish.
// Not in the activity log (it fires every few seconds), as a funnel's draft is not (funnels/funnelExtras.js).
staff.put(
  '/:blockId',
  EDIT,
  validate({
    params,
    body: Joi.object({
      html: Joi.string().allow('').max(MAX_HTML).required(),
      css: Joi.string().allow('').max(MAX_CSS).default(''),
      version: Joi.string().pattern(VERSION_RE).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const workspaceId = req.tenant.workspaceId;
    const { blockId } = req.params;
    const { html, css, version } = req.body;
    const existing = await db.HtmlBlock.findOne({ where: { workspaceId, blockId } });
    if (!existing && (await db.HtmlBlock.count({ where: { workspaceId } })) >= MAX_PER_STORE) {
      throw new ValidationError([{ field: 'blockId', message: `A store may keep ${MAX_PER_STORE} HTML blocks` }]);
    }
    const now = existing && versionOf(existing.html, existing.css);
    if (existing && version && now !== version && now !== versionOf(html, css)) {
      throw new ConflictError('The code was changed somewhere else', 'HTML_BLOCK_CHANGED');
    }
    const b = existing
      ? await existing.update({ html, css, updatedBy: req.user.id })
      : await db.HtmlBlock.create({ workspaceId, blockId, html, css, updatedBy: req.user.id });
    res.json({ block: view(blockId, b, false) });
  })
);

// Mounted at /api/v1/store/:workspaceId/html-blocks — the storefront's html_block element reads here.
//   ?v=<version>  the code a published page went live with (props.version).
//   ?draft=1      the code being edited, for the editor's preview only (X-Store-Preview).
//   neither       the block's last published version, for a page that names none.
const store = Router({ mergeParams: true });
store.use(requireStoreFeature('html_blocks'));
store.get(
  '/:blockId',
  resolvePublicWorkspace,
  validate({
    params: Joi.object({ workspaceId: Joi.string().required(), blockId: BLOCK_ID }),
    query: Joi.object({ v: Joi.string().pattern(VERSION_RE).optional(), draft: Joi.string().valid('1').optional(), from: Joi.string().pattern(BLOCK_ID_RE).optional() }),
  }),
  asyncHandler(async (req, res) => {
    const workspaceId = req.publicWorkspace.id;
    const { blockId } = req.params;
    if (req.query.draft) {
      if (!isStorePreviewRequest(req, workspaceId)) throw new NotFoundError('HTML block');
      const { row } = await draftOf(workspaceId, blockId, req.query.from);
      if (!hasCode(row)) throw new NotFoundError('HTML block');
      res.set('Cache-Control', 'private, no-store');
      return res.json({ block: { blockId, html: row.html, css: row.css } });
    }
    // Every view of the page asks: one read a store a minute. A version never changes once kept.
    const block = await cached(workspaceId, `html-block:${blockId}:${req.query.v || 'live'}`, async () => {
      let version = req.query.v;
      if (!version) {
        const b = await db.HtmlBlock.findOne({ where: { workspaceId, blockId }, attributes: ['publishedVersion'] });
        version = b && b.publishedVersion;
      }
      if (!version) return null;
      const v = await db.HtmlBlockVersion.findOne({ where: { workspaceId, blockId, version }, attributes: ['html', 'css'] });
      return hasCode(v) ? { blockId, html: v.html, css: v.css } : null;
    });
    if (!block) throw new NotFoundError('HTML block');
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ block });
  })
);

module.exports = { staff, store, stampForPublish, keepCopies, dropUnused, eachBlock, versionOf, MAX_HTML, MAX_CSS, MAX_PER_STORE };
