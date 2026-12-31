'use strict';

const crypto = require('crypto');
const db = require('../../db/models');
const { AppError, NotFoundError } = require('../../core/errors/AppError');
const { storeFeatureOn } = require('../../core/middleware/storeFeatures');
const { recordAudit } = require('../audit/auditService');
const { liveLook, withDraft } = require('./lookDraft');

const Op = db.Sequelize.Op;

/**
 * Kept copies of the store (STORE_FEATURES store_copies).
 *
 * A copy is a website of its own: every page as it is being edited, the look
 * with them, nothing shared with the site it was taken from. So it opens in
 * the same editor, is changed without a shopper seeing it, and goes live with
 * the same publish.
 *
 * A store shows one site. Publishing another one swaps the two (takeOver): the
 * one that was live becomes a kept copy with the look it had, so going back is
 * publishing it again. What belongs to the store and not to a design (its
 * domains, its address in shared links) goes with whichever site is live.
 *
 * Products, orders and settings are the store's: no copy holds them.
 */

const FEATURE = 'store_copies';
const MAX_SITES = 20;
const LOOK_KEYS = Object.freeze([
  'storeTheme', 'primaryColor', 'primaryColorSource', 'primaryColorDark', 'secondaryColor', 'fontFamily', 'cornerRadius',
  'header', 'footer', 'storePages', 'xsLook', 'xsTokens', 'storeWords', 'fonts',
  'mobileToolbar', 'toolbar',
]);

const clone = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const copiesOn = () => storeFeatureOn(FEATURE);

/**
 * A look kept whole, in the shape of websites.look_draft. A draft lays only
 * what differs from its `base` over the live look; a base no look can equal
 * makes every key the copy's own, the ones it leaves empty included.
 */
function wholeLook({ logoUrl, themeSettings }) {
  const look = { logoUrl: logoUrl || null, themeSettings: {} };
  const base = { logoUrl: '', themeSettings: {} };
  for (const key of LOOK_KEYS) {
    base.themeSettings[key] = '';
    const value = themeSettings[key];
    if (value !== undefined && value !== null && value !== '') look.themeSettings[key] = clone(value);
  }
  return { look, base };
}

/** The site shoppers are served (pagesService.getPublishedPageForStore picks the same one). */
function liveSite(workspaceId, options = {}) {
  return db.Website.findOne({
    where: { workspaceId, status: 'published', publishedRevisionId: { [Op.ne]: null } },
    order: [['updatedAt', 'DESC']],
    ...options,
  });
}

/**
 * The site a page made outside the editor goes to (AI, the quick start): the
 * live one, never a copy kept aside. `order` picks it as before while no store
 * keeps copies, and until something is published.
 */
async function storeSite(workspaceId, order) {
  const live = copiesOn() ? await liveSite(workspaceId) : null;
  return live || db.Website.findOne({ where: { workspaceId, ...(copiesOn() ? { copyName: null } : {}) }, order });
}

/** Gives every "HTML code" section of a copied tree a block of its own (customCode/htmlBlocks.js keepCopies). */
function ownBlocks(tree) {
  require('../customCode/htmlBlocks').eachBlock(tree, (props) => {
    if (typeof props.blockId !== 'string') return;
    delete props.version;
    props.copyOf = props.blockId;
    props.blockId = crypto.randomBytes(8).toString('hex');
  });
  return tree;
}

async function copySite(workspaceId, websiteId, { name }, req) {
  return db.sequelize.transaction(async (transaction) => {
    const workspace = await lockStore(workspaceId, transaction);
    const source = await db.Website.findOne({ where: { id: websiteId, workspaceId }, transaction });
    if (!source) throw new NotFoundError('Website');
    if ((await db.Website.count({ where: { workspaceId }, transaction })) >= MAX_SITES) {
      throw new AppError('STORE_COPIES_LIMIT', `A store keeps up to ${MAX_SITES} copies: delete one first`, 409);
    }

    const copy = await db.Website.create(
      {
        workspaceId,
        name: source.name,
        copyName: name,
        subdomain: `copy-${crypto.randomBytes(8).toString('hex')}`,
        status: 'draft',
        sourceTemplateVersionId: source.sourceTemplateVersionId,
        globalStyles: clone(source.globalStyles),
        seo: clone(source.seo),
        lookDraft: wholeLook(withDraft(liveLook(workspace), source.lookDraft)),
      },
      { transaction }
    );

    const pages = await db.WebsitePage.findAll({ where: { workspaceId, websiteId }, order: [['path', 'ASC']], transaction });
    const pageIds = new Map();
    for (const page of pages) {
      const draftData = ownBlocks(clone(page.draftData));
      const made = await db.WebsitePage.create(
        {
          workspaceId,
          websiteId: copy.id,
          path: page.path,
          title: page.title,
          pageType: page.pageType,
          draftData,
          publishedData: null,
          seo: clone(page.seo),
          showInHeader: page.showInHeader,
          showInFooter: page.showInFooter,
          isActive: page.isActive,
          menuOrder: page.menuOrder,
        },
        { transaction }
      );
      pageIds.set(page.id, made.id);
      await require('../customCode/htmlBlocks').keepCopies(workspaceId, draftData, { transaction, whole: true });
      // The page's words in the store's other languages are kept under its id (translations/contentTranslations.js).
      await db.sequelize.query(
        `INSERT INTO translations (id, workspace_id, entity_type, entity_id, locale, field, value, updated_by, created_at, updated_at)
         SELECT gen_random_uuid(), workspace_id, entity_type, :to, locale, field, value, updated_by, NOW(), NOW()
           FROM translations
          WHERE workspace_id = :workspaceId AND entity_type = 'page' AND entity_id = :from`,
        { replacements: { workspaceId, from: page.id, to: made.id }, transaction }
      );
    }
    // Old addresses keep leading to their pages once the copy is live.
    const redirects = await db.WebsitePageRedirect.findAll({ where: { workspaceId, websiteId }, transaction });
    await db.WebsitePageRedirect.bulkCreate(
      redirects.map((r) => ({
        workspaceId,
        websiteId: copy.id,
        fromPath: r.fromPath,
        toPath: r.toPath,
        pageId: pageIds.get(r.pageId) || null,
        statusCode: r.statusCode,
      })),
      { transaction }
    );

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'website.copy',
      entityType: 'Website',
      entityId: copy.id,
      after: { copyName: name, pageCount: pages.length },
      metadata: { fromWebsiteId: websiteId },
      req,
      transaction,
    });
    return copy;
  });
}

/** One publish at a time a store, without holding up the orders that point at it. */
function lockStore(workspaceId, transaction) {
  return db.Workspace.findByPk(workspaceId, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
}

/**
 * Called by a publish and a rollback, before `website` is marked published.
 * When another site is live, the two change places; when none is, only the
 * waiting look goes live. Nothing to do for the site that is live already:
 * its look is published by the editor, as before.
 */
async function takeOver(workspaceId, website, req, transaction) {
  const live = await liveSite(workspaceId, { transaction });
  const stale = { workspaceId, status: 'published', id: { [Op.notIn]: [website.id, ...(live ? [live.id] : [])] } };
  // Published once and never taken down, before copies: only one site is shown, and an edit must not bring these back.
  await db.Website.update({ status: 'draft' }, { where: stale, transaction });
  if (live && live.id === website.id) return;

  const workspace = await db.Workspace.findByPk(workspaceId, { transaction });
  const look = liveLook(workspace);
  if (live) {
    const address = live.subdomain;
    const other = website.subdomain;
    // Unique across stores: one of the two steps aside first.
    await live.update(
      { status: 'draft', lookDraft: wholeLook(withDraft(look, live.lookDraft)), subdomain: `swap-${crypto.randomBytes(8).toString('hex')}` },
      { transaction }
    );
    await website.update({ subdomain: address }, { transaction });
    await live.update({ subdomain: other }, { transaction });
    await db.WebsitePage.update({ publishedData: null }, { where: { workspaceId, websiteId: live.id }, transaction });
    await db.Domain.update({ websiteId: website.id }, { where: { workspaceId, websiteId: live.id }, transaction });
  }
  await publishLook(workspaceId, website, look, req, transaction);
}

/** The look waiting with `website` goes live with its pages: the workspace's own checks refuse one that cannot be shown, and the publish with it. */
async function publishLook(workspaceId, website, look, req, transaction) {
  if (!website.lookDraft) return;
  await require('../workspaces/workspaceService').updateWorkspace(
    { workspaceId, patch: withDraft(look || liveLook(await db.Workspace.findByPk(workspaceId, { transaction })), website.lookDraft) },
    req,
    { transaction }
  );
  await website.update({ lookDraft: null }, { transaction });
}

/** A domain is the store's: deleting a site that is not live leaves it on the one that is. */
async function keepDomains(workspaceId, websiteId, transaction) {
  const live = await liveSite(workspaceId, { transaction });
  if (live && live.id !== websiteId) await db.Domain.update({ websiteId: live.id }, { where: { workspaceId, websiteId }, transaction });
}

module.exports = { FEATURE, MAX_SITES, LOOK_KEYS, copiesOn, wholeLook, copySite, lockStore, takeOver, publishLook, storeSite, keepDomains, ownBlocks };
