'use strict';

const db = require('../../db/models');
const env = require('../../config/env');
const { scoped } = require('../../core/utils/scopedRepository');
const { AppError, NotFoundError, ConflictError, ValidationError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const slugify = require('../../core/utils/slugify');
const { validatePageTree, EMPTY_TREE } = require('./pageTree');
const galleryPlan = require('./galleryPlan');
const { pickPageFlags, assertPageActive } = require('./pageFlags');
const siteCopies = require('./siteCopies');
const { versionOf, assertNotNewer } = require('./draftVersion');

const Op = db.Sequelize.Op;

/**
 * Page engine. Workspace-scoped staff tooling, plus `getPublishedPageForStore`
 * for the public render-data API under /store/:workspaceId.
 *
 * Draft/publish separation is absolute: staff edits only write the draft
 * columns; the storefront renders only the frozen `snapshot` of the website's
 * current `publishedRevisionId`. Publishing writes a new numbered
 * WebsiteRevision; rollback just repoints `publishedRevisionId`.
 * `WebsitePage.publishedData` is a convenience mirror, never the render source.
 */

// --- helpers --------------------------------------------------------------

// One-time deep copy — the result shares no reference with the source, so a
// later edit to a template can never reach a website already created from it.
function deepClone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

const PAGE_TYPES = ['home', 'product', 'collection', 'static', 'blog_post', 'cart', 'custom'];

// --- path helpers -----------------------------------------------------------

function normalizePath(input) {
  let p = String(input == null ? '/' : input).trim().toLowerCase();
  p = p.replace(/\\+/g, '/');
  if (p === '' || p === '/') return '/';
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

// The storefront's own top-level routes (apps/storefront/src/app/store/
// [workspaceId]/*). Next.js serves those before the catch-all that renders
// merchant pages, so a page at "/cart" or "/products/sale" would be saved,
// published — and never shown. The whole first segment is reserved.
const RESERVED_PAGE_SEGMENTS = Object.freeze(['f', 'cart', 'checkout', 'products', 'orders', 'offer', 'track', 'preview', 'pay', 'policies', 'downloads', 'affiliate', 'subscriptions', 'looks', 'learn', 'store-reviews', 'sitemap.xml', 'robots.txt', 'account', 'blog', 'compare', 'gift-card', 'r', 'unsubscribe', 'search', 'login', 'register', 'manifest.webmanifest']);

/** 422 PAGE_PATH_RESERVED when a normalised path would be shadowed by a storefront route. */
function assertPathNotReserved(path) {
  const first = path.split('/')[1];
  if (!first || !RESERVED_PAGE_SEGMENTS.includes(first)) return;
  const message = `"/${first}" is used by the storefront itself, so a page there would never be shown. Choose another path.`;
  throw new AppError('PAGE_PATH_RESERVED', message, 422, [{ field: 'path', message, reserved: first }]);
}

/**
 * The first free address for a new site. Two sites named alike at the same
 * moment (every Arabic name starts from the same "site-site") would both be
 * told the same one is free, and the second refused with a 409: the lock,
 * held until the caller's transaction ends, makes the second wait and see it taken.
 */
async function ensureUniqueSubdomain(base, transaction) {
  let root = slugify(base).replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
  if (root.length < 3) root = `${root || 'site'}-site`;
  root = root.slice(0, 55);
  await db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext($key))', { bind: { key: `website.subdomain:${root}` }, transaction });
  let candidate = root;
  let n = 1;
  // subdomain is globally unique, so this is not workspace-scoped.
  while (await db.Website.findOne({ where: { subdomain: candidate }, attributes: ['id'], transaction })) {
    candidate = `${root}-${++n}`;
  }
  return candidate;
}

// --- internal loaders -----------------------------------------------------

async function loadWebsite(workspaceId, websiteId, transaction) {
  return scoped(db.Website, workspaceId).findByPkOrThrow(websiteId, transaction ? { transaction } : {});
}

async function loadPage(workspaceId, websiteId, pageId, transaction, lock) {
  const page = await db.WebsitePage.findOne({
    where: { id: pageId, websiteId, workspaceId },
    ...(transaction ? { transaction } : {}),
    ...(lock ? { lock } : {}),
  });
  if (!page) throw new NotFoundError('Page');
  return page;
}

// --- websites -----------------------------------------------------------

async function createWebsite(workspaceId, data, req) {
  // Named styles feed the storefront's stylesheet: checked here as on update.
  if (data.globalStyles !== undefined) {
    const problems = require('./elementStyle').namedStyleProblems(data.globalStyles);
    if (problems.length) throw new ValidationError(problems, 'Invalid global styles');
  }
  return db.sequelize.transaction(async (t) => {
    // Optionally seed the site from a ready-made template.
    let templateVersion = null;
    if (data.templateVersionId) {
      templateVersion = await db.TemplateVersion.findOne({
        where: { id: data.templateVersionId, isActive: true },
        // Only what the gallery offers: an unpublished template is not one of them.
        include: [{ model: db.Template, as: 'template', attributes: ['id', 'isFree'], where: { isPublished: true } }],
        transaction: t,
      });
      if (!templateVersion) throw new NotFoundError('TemplateVersion');
      // As with a paid theme (themes/themesCatalog.js): there is no way to buy one yet.
      if (!templateVersion.template.isFree) throw new AppError('TEMPLATE_PURCHASE_UNAVAILABLE', 'Paid templates cannot be bought yet', 402);
    }

    const subdomain = await ensureUniqueSubdomain(data.subdomain || data.name, t);

    // Template's globalStyles is the starting point; any globalStyles the
    // merchant sent in THIS request override it per key (not the other way).
    const baseStyles = templateVersion ? deepClone(templateVersion.globalStyles || {}) : {};
    const globalStyles = { ...baseStyles, ...(data.globalStyles || {}) };

    const website = await scoped(db.Website, workspaceId).create(
      {
        name: data.name,
        subdomain,
        status: 'draft',
        sourceTemplateVersionId: templateVersion ? templateVersion.id : null,
        globalStyles,
        seo: data.seo || {},
      },
      { transaction: t }
    );

    // Deep-copy every template page into a real WebsitePage. After this the
    // website owns its own copy — editing the template never touches it.
    const createdPages = [];
    if (templateVersion) {
      const templatePages = Array.isArray(templateVersion.pages) ? templateVersion.pages : [];
      for (const tp of templatePages) {
        const path = normalizePath(tp.path || '/');
        const draftData = deepClone(tp.builderData || EMPTY_TREE);
        validatePageTree(draftData, { label: `template page "${path}"` });
        const pageType = PAGE_TYPES.includes(tp.pageType) ? tp.pageType : path === '/' ? 'home' : 'custom';

        const page = await db.WebsitePage.create(
          {
            workspaceId,
            websiteId: website.id,
            path,
            title: tp.title || 'Untitled',
            pageType,
            draftData,
            publishedData: null,
            seo: deepClone(tp.seo || {}) || {},
          },
          { transaction: t }
        );
        createdPages.push(page);
      }
    }

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'website.create',
      entityType: 'Website',
      entityId: website.id,
      after: website.toJSON(),
      metadata: templateVersion
        ? { fromTemplateVersionId: templateVersion.id, pagesCopied: createdPages.length }
        : undefined,
      req,
      transaction: t,
    });

    return { website, pages: createdPages };
  });
}

async function listWebsites(workspaceId) {
  // The look's draft is for the editor, which opens one site.
  return db.Website.findAll({ where: { workspaceId }, attributes: { exclude: ['lookDraft'] }, order: [['createdAt', 'ASC']] });
}

async function getWebsite(workspaceId, websiteId) {
  const website = await loadWebsite(workspaceId, websiteId);
  const pages = await db.WebsitePage.findAll({
    where: { workspaceId, websiteId },
    order: [['path', 'ASC']],
  });
  let publishedRevision = null;
  if (website.publishedRevisionId) {
    const rev = await db.WebsiteRevision.findOne({
      where: { id: website.publishedRevisionId, websiteId },
      attributes: ['id', 'revisionNumber', 'note', 'createdAt'],
    });
    if (rev) publishedRevision = rev;
  }
  return {
    website: withLookVersion(website),
    pages: pages.map((p) => ({
      ...p.toJSON(),
      isLive: p.publishedData != null,
      draftVersion: versionOf(p.draftData),
    })),
    publishedRevision,
  };
}

/** The site with which look draft it holds (draftVersion.js), for the editor to give back with its next save. */
const withLookVersion = (website) => ({ ...website.toJSON(), lookDraftVersion: versionOf(website.lookDraft) });

/** Locked, so of two saves made over the same draft the second is refused. */
const saveLookDraft = (workspaceId, websiteId, { lookDraft, lookDraftVersion }) =>
  db.sequelize.transaction(async (transaction) => {
    const website = await db.Website.findOne({ where: { id: websiteId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!website) throw new NotFoundError('Website');
    assertNotNewer(lookDraftVersion, website.lookDraft, lookDraft, 'The store look was changed somewhere else', 'LOOK_DRAFT_CHANGED');
    // Silent: of two published sites shoppers get the one edited last, and a draft is no edit they should notice.
    await website.update({ lookDraft }, { transaction, silent: true });
    return website;
  });

async function updateWebsite(workspaceId, websiteId, data, req) {
  // The look's draft saves by itself while the merchant edits and shows nowhere:
  // the audit log has the publish that puts it live, not every pause in between.
  const website =
    data.lookDraft === undefined ? await loadWebsite(workspaceId, websiteId) : await saveLookDraft(workspaceId, websiteId, data);
  const { lookDraft: _draft, lookDraftVersion: _held, ...rest } = data;
  if (Object.keys(rest).length === 0) return withLookVersion(website);

  const before = website.toJSON();
  const patch = {};
  if (data.name !== undefined) patch.name = data.name;
  if (data.copyName !== undefined) patch.copyName = data.copyName || null;
  if (data.globalStyles !== undefined) {
    // Named styles feed the storefront's stylesheet: check them like a page tree's.
    const problems = require('./elementStyle').namedStyleProblems(data.globalStyles);
    if (problems.length) throw new ValidationError(problems, 'Invalid global styles');
    patch.globalStyles = data.globalStyles;
  }
  if (data.seo !== undefined) patch.seo = data.seo;
  await website.update(patch);
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'website.update',
    entityType: 'Website',
    entityId: website.id,
    before,
    after: website.toJSON(),
    req,
  });
  return withLookVersion(website);
}

async function deleteWebsite(workspaceId, websiteId, req) {
  const website = await loadWebsite(workspaceId, websiteId);
  const before = website.toJSON();
  // pages / revisions / redirects cascade via FK.
  await db.sequelize.transaction(async (transaction) => {
    await siteCopies.keepDomains(workspaceId, websiteId, transaction);
    await website.destroy({ transaction });
  });
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'website.delete',
    entityType: 'Website',
    entityId: websiteId,
    before,
    req,
  });
  return { deleted: true };
}

// --- pages ------------------------------------------------------------------

async function createPage(workspaceId, websiteId, data, req) {
  await loadWebsite(workspaceId, websiteId);
  const path = normalizePath(data.path);
  assertPathNotReserved(path);
  const draftData = data.draftData !== undefined ? data.draftData : EMPTY_TREE;
  validatePageTree(draftData, { label: `page "${path}"` });
  await galleryPlan.assertGalleriesKept(workspaceId, EMPTY_TREE, draftData);

  const clash = await db.WebsitePage.findOne({ where: { websiteId, path }, attributes: ['id'] });
  if (clash) throw new ConflictError(`A page already exists at "${path}"`, 'PAGE_PATH_TAKEN');

  const page = await db.WebsitePage.create({
    workspaceId,
    websiteId,
    path,
    title: data.title,
    pageType: data.pageType || 'custom',
    draftData,
    publishedData: null,
    seo: data.seo || {},
    ...pickPageFlags(data),
  });
  // A duplicated page's "HTML code" sections get code of their own (customCode/htmlBlocks.js), as a copied section's do.
  await require('../customCode/htmlBlocks').keepCopies(workspaceId, draftData);

  // A freshly (re)created path must resolve to this page, not keep redirecting.
  await db.WebsitePageRedirect.destroy({ where: { websiteId, fromPath: path } });

  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'page.create',
    entityType: 'WebsitePage',
    entityId: page.id,
    after: page.toJSON(),
    req,
  });
  return { ...page.toJSON(), draftVersion: versionOf(page.draftData) };
}

async function listPages(workspaceId, websiteId) {
  await loadWebsite(workspaceId, websiteId);
  const pages = await db.WebsitePage.findAll({
    where: { workspaceId, websiteId },
    order: [['path', 'ASC']],
  });
  return pages.map((p) => ({ ...p.toJSON(), isLive: p.publishedData != null, draftVersion: versionOf(p.draftData) }));
}

async function getPage(workspaceId, websiteId, pageId) {
  const page = await loadPage(workspaceId, websiteId, pageId);
  const redirects = await db.WebsitePageRedirect.findAll({
    where: { websiteId, [Op.or]: [{ pageId }, { toPath: page.path }] },
    attributes: ['fromPath', 'toPath', 'statusCode'],
  });
  return { ...page.toJSON(), isLive: page.publishedData != null, draftVersion: versionOf(page.draftData), incomingRedirects: redirects };
}

async function updatePage(workspaceId, websiteId, pageId, data, req) {
  return db.sequelize.transaction(async (t) => {
    await scoped(db.Website, workspaceId).findByPkOrThrow(websiteId, { transaction: t });
    // A draft is saved over the one it was made from (draftVersion.js): of two at once, the second waits and is checked.
    const page = await loadPage(workspaceId, websiteId, pageId, t, data.draftData !== undefined && t.LOCK.UPDATE);
    const before = page.toJSON();

    const patch = { ...pickPageFlags(data) };
    if (data.title !== undefined) patch.title = data.title;
    if (data.pageType !== undefined) patch.pageType = data.pageType;
    if (data.seo !== undefined) patch.seo = data.seo;
    if (data.draftData !== undefined) {
      assertNotNewer(data.draftVersion, before.draftData, data.draftData, 'The page was changed somewhere else', 'PAGE_CHANGED');
      validatePageTree(data.draftData, { label: `page "${page.path}"` });
      await galleryPlan.assertGalleriesKept(workspaceId, before.draftData, data.draftData, { transaction: t });
      patch.draftData = data.draftData;
      // A copied "HTML code" section gets its own copy of the code (customCode/htmlBlocks.js).
      await require('../customCode/htmlBlocks').keepCopies(workspaceId, data.draftData, { transaction: t });
    }

    let redirect = null;
    if (data.path !== undefined) {
      const newPath = normalizePath(data.path);
      const oldPath = page.path;
      if (newPath !== oldPath) {
        // Only a move is checked: a page already sitting on a reserved path
        // (from before the list) can still be edited, and moved off it.
        assertPathNotReserved(newPath);
        const clash = await db.WebsitePage.findOne({
          where: { websiteId, path: newPath, id: { [Op.ne]: pageId } },
          attributes: ['id'],
          transaction: t,
        });
        if (clash) throw new ConflictError(`Another page already uses the path "${newPath}"`, 'PAGE_PATH_TAKEN');

        // The new path must resolve to THIS page — drop any redirect sending it elsewhere.
        await db.WebsitePageRedirect.destroy({ where: { websiteId, fromPath: newPath }, transaction: t });

        // Only a *published* page's URL is "real" and worth preserving.
        const isLive = page.publishedData != null;
        if (isLive) {
          // Collapse chains: anything that pointed at the old path now points at the new one.
          await db.WebsitePageRedirect.update(
            { toPath: newPath, pageId },
            { where: { websiteId, toPath: oldPath }, transaction: t }
          );
          const [row, created] = await db.WebsitePageRedirect.findOrCreate({
            where: { websiteId, fromPath: oldPath },
            defaults: { workspaceId, websiteId, fromPath: oldPath, toPath: newPath, pageId, statusCode: 301 },
            transaction: t,
          });
          if (!created) {
            await row.update({ toPath: newPath, pageId, statusCode: 301 }, { transaction: t });
          }
          redirect = row;
        }
        patch.path = newPath;
      }
    }

    await page.update(patch, { transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'page.update',
      entityType: 'WebsitePage',
      entityId: page.id,
      before,
      after: page.toJSON(),
      metadata: redirect ? { redirectFrom: redirect.fromPath, redirectTo: redirect.toPath } : undefined,
      req,
      transaction: t,
    });

    return { ...page.toJSON(), isLive: page.publishedData != null, draftVersion: versionOf(page.draftData), redirectCreated: redirect ? redirect.toJSON() : null };
  });
}

/**
 * A change to part of a page's draft: `change(tree)` gets a copy of it and
 * edits it in place. The page is locked from the read to the write, so two
 * changes sent at once (an assistant's, modules/mcp) both stay.
 */
async function editPageTree(workspaceId, websiteId, pageId, change, req) {
  return db.sequelize.transaction(async (t) => {
    const page = await db.WebsitePage.findOne({ where: { id: pageId, websiteId, workspaceId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!page) throw new NotFoundError('Page');
    const before = page.toJSON();
    const tree = deepClone(page.draftData || EMPTY_TREE);
    const result = await change(tree);
    validatePageTree(tree, { label: `page "${page.path}"` });
    await galleryPlan.assertGalleriesKept(workspaceId, before.draftData, tree, { transaction: t });
    await page.update({ draftData: tree }, { transaction: t });
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'page.update',
      entityType: 'WebsitePage',
      entityId: page.id,
      before,
      after: page.toJSON(),
      req,
      transaction: t,
    });
    return result;
  });
}

async function deletePage(workspaceId, websiteId, pageId, req) {
  const page = await loadPage(workspaceId, websiteId, pageId);
  const before = page.toJSON();
  // Redirects that target this page have page_id set to NULL by the FK; they
  // still resolve by to_path string. The live snapshot is untouched until the
  // next publish, so a deleted-but-still-published page keeps serving until then.
  await page.destroy();
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'page.delete',
    entityType: 'WebsitePage',
    entityId: pageId,
    before,
    metadata: before.publishedData != null ? { wasLive: true, republishToRemoveFromLive: true } : undefined,
    req,
  });
  return { deleted: true, wasLive: before.publishedData != null };
}

// --- publish / revisions / rollback --------------------------------------

/** `withLook`: the look waiting with the site goes live in the same step (the editor publishes its own). */
async function publishWebsite(workspaceId, websiteId, userId, note, req, { withLook = false } = {}) {
  return db.sequelize.transaction(async (t) => {
    if (siteCopies.copiesOn()) await siteCopies.lockStore(workspaceId, t);
    // Lock the website row: serialises concurrent publishes so they can't both
    // claim the same revision_number (unique (website_id, revision_number)).
    const website = await db.Website.findOne({
      where: { id: websiteId, workspaceId },
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    if (!website) throw new NotFoundError('Website');

    const pages = await db.WebsitePage.findAll({
      where: { workspaceId, websiteId },
      order: [['path', 'ASC']],
      transaction: t,
    });

    // --- pre-publish validation: collect every problem, then reject once ---
    const problems = [];
    if (pages.length === 0) {
      problems.push({ field: 'pages', message: 'This site has no pages — add a home page at "/" before publishing' });
    } else if (!pages.some((p) => p.path === '/')) {
      problems.push({ field: 'pages', message: 'This site has no home page — create a page at path "/" before publishing' });
    }
    for (const p of pages) {
      try {
        validatePageTree(p.draftData, { requireContent: true, label: `page "${p.path}"` });
      } catch (err) {
        if (err instanceof ValidationError && Array.isArray(err.details)) {
          err.details.forEach((d) => problems.push({ pageId: p.id, path: p.path, field: d.field, message: d.message }));
        } else {
          throw err;
        }
      }
    }
    if (problems.length) {
      throw new ValidationError(problems, 'Website cannot be published yet — fix the issues below');
    }

    const maxRow = await db.WebsiteRevision.findOne({
      where: { websiteId },
      order: [['revisionNumber', 'DESC']],
      attributes: ['revisionNumber'],
      transaction: t,
    });
    const revisionNumber = (maxRow ? maxRow.revisionNumber : 0) + 1;

    const snapshotPages = [];
    // The drafts this publish wrote to: the editor takes them, or its next save would be made over an old one.
    const redrafted = [];
    for (const p of pages) {
      // A countdown's "N hours" becomes a fixed date the first time it goes live (countdownDeadline.js).
      const stamped = require('./countdownDeadline').stampCountdowns(p.draftData);
      if (stamped.changed) {
        await p.update({ draftData: stamped.tree }, { transaction: t });
        redrafted.push({ id: p.id, path: p.path, draftData: p.draftData, draftVersion: versionOf(p.draftData) });
      }
      await p.update({ publishedData: p.draftData }, { transaction: t });
      snapshotPages.push({
        id: p.id,
        path: p.path,
        title: p.title,
        pageType: p.pageType,
        // Linked sections are frozen with the saved section's current content, and
        // each "HTML code" section with the code it goes live with (customCode/htmlBlocks.js).
        data: await require('../customCode/htmlBlocks').stampForPublish(
          workspaceId,
          await require('../savedSections/savedSectionsService').resolveLinkedSections(workspaceId, p.draftData, {
            transaction: t,
            stampCountdowns: true,
          }),
          { transaction: t }
        ),
        seo: p.seo,
      });
    }

    const snapshot = {
      pages: snapshotPages,
      globalStyles: website.globalStyles,
      seo: website.seo,
    };

    const revision = await db.WebsiteRevision.create(
      {
        workspaceId,
        websiteId,
        revisionNumber,
        snapshot,
        publishedByUserId: userId,
        note: note || null,
      },
      { transaction: t }
    );

    if (siteCopies.copiesOn()) await siteCopies.takeOver(workspaceId, website, req, t);
    if (withLook) await siteCopies.publishLook(workspaceId, website, null, req, t);
    await website.update({ status: 'published', publishedRevisionId: revision.id }, { transaction: t });
    await require('../customCode/htmlBlocks').dropUnused(workspaceId, { transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: userId,
      action: 'website.publish',
      entityType: 'Website',
      entityId: website.id,
      after: { revisionId: revision.id, revisionNumber, pageCount: snapshotPages.length },
      metadata: { revisionNumber },
      req,
      transaction: t,
    });

    return { website, revision, pages: redrafted };
  });
}

async function listRevisions(workspaceId, websiteId) {
  await loadWebsite(workspaceId, websiteId);
  const revisions = await db.WebsiteRevision.findAll({
    where: { workspaceId, websiteId },
    order: [['revisionNumber', 'DESC']],
    attributes: ['id', 'revisionNumber', 'note', 'publishedByUserId', 'createdAt', 'snapshot'],
  });
  return revisions.map((r) => ({
    id: r.id,
    revisionNumber: r.revisionNumber,
    note: r.note,
    publishedByUserId: r.publishedByUserId,
    createdAt: r.createdAt,
    pageCount: Array.isArray(r.snapshot && r.snapshot.pages) ? r.snapshot.pages.length : 0,
  }));
}

async function rollbackToRevision(workspaceId, websiteId, revisionId, userId, req) {
  return db.sequelize.transaction(async (t) => {
    if (siteCopies.copiesOn()) await siteCopies.lockStore(workspaceId, t);
    const website = await db.Website.findOne({
      where: { id: websiteId, workspaceId },
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    if (!website) throw new NotFoundError('Website');

    const revision = await db.WebsiteRevision.findOne({
      where: { id: revisionId, websiteId, workspaceId },
      transaction: t,
    });
    if (!revision) throw new NotFoundError('WebsiteRevision');

    const snapshot = revision.snapshot || {};
    const snapPages = Array.isArray(snapshot.pages) ? snapshot.pages : [];
    const snapById = new Map(snapPages.map((sp) => [sp.id, sp]));

    // Keep the convenience mirror (publishedData) consistent with the revision
    // we're rolling back to. The render path itself reads the snapshot, so this
    // is purely for the staff "isLive" view.
    const pages = await db.WebsitePage.findAll({ where: { workspaceId, websiteId }, transaction: t });
    for (const p of pages) {
      const sp = snapById.get(p.id);
      await p.update({ publishedData: sp ? sp.data : null }, { transaction: t });
    }

    if (siteCopies.copiesOn()) await siteCopies.takeOver(workspaceId, website, req, t);
    await website.update({ status: 'published', publishedRevisionId: revision.id }, { transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: userId,
      action: 'website.rollback',
      entityType: 'Website',
      entityId: website.id,
      after: { revisionId: revision.id, revisionNumber: revision.revisionNumber },
      metadata: { rolledBackToRevision: revision.revisionNumber },
      req,
      transaction: t,
    });

    return { website, revision };
  });
}

// --- public render-data API ---------------------------------------------

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return null;
}

function resolveOg({ website, path, pageTitle, pageSeo, siteSeo }) {
  const title =
    firstNonEmpty(pageSeo.ogTitle, pageSeo.title, pageTitle, siteSeo.ogTitle, siteSeo.title, website.name) ||
    'Untitled page';
  const description =
    firstNonEmpty(pageSeo.ogDescription, pageSeo.description, siteSeo.ogDescription, siteSeo.description) ||
    `${website.name}${pageTitle ? ` — ${pageTitle}` : ''}`;
  const image =
    firstNonEmpty(pageSeo.ogImage, pageSeo.image, siteSeo.ogImage, siteSeo.image) ||
    `${String(env.appUrl).replace(/\/$/, '')}/og-default.png`;
  const base = `https://${website.subdomain}.${env.platformRootDomain}`;
  const url = firstNonEmpty(pageSeo.canonical) || `${base}${path === '/' ? '' : path}`;
  return { title, description, image, url, type: 'website' };
}

function buildRenderData(website, snapshot, snapPage, path) {
  const pageSeo = snapPage.seo || {};
  const siteSeo = snapshot.seo || {};
  return {
    page: {
      // Its translations are kept under it (translations/contentTranslations.js).
      id: snapPage.id || null,
      path: snapPage.path,
      title: snapPage.title,
      pageType: snapPage.pageType,
      tree: snapPage.data,
      seo: pageSeo,
      og: resolveOg({ website, path, pageTitle: snapPage.title, pageSeo, siteSeo }),
    },
    site: {
      name: website.name,
      subdomain: website.subdomain,
      globalStyles: snapshot.globalStyles || {},
      seo: siteSeo,
    },
  };
}

/**
 * Public: given a workspace and a path, return the currently-published render
 * data for that page, or signal a permanent redirect, or 404. Reads only the
 * frozen snapshot of the workspace's live website.
 */
async function getPublishedPageForStore(workspaceId, rawPath) {
  const path = normalizePath(rawPath || '/');

  const website = await db.Website.findOne({
    where: { workspaceId, status: 'published', publishedRevisionId: { [Op.ne]: null } },
    order: [['updatedAt', 'DESC']],
  });
  if (!website) throw new NotFoundError('Website');

  const revision = await db.WebsiteRevision.findOne({
    where: { id: website.publishedRevisionId, websiteId: website.id },
  });
  if (!revision) throw new NotFoundError('Website');

  const snapshot = revision.snapshot || {};
  const snapPages = Array.isArray(snapshot.pages) ? snapshot.pages : [];
  const match = snapPages.find((p) => p.path === path);
  if (match) {
    // A page the merchant switched off is gone from the store at once.
    await assertPageActive(website.id, path);
    const data = buildRenderData(website, snapshot, match, path);
    // Without the plan's about_gallery the page is served without its galleries (galleryPlan.js).
    data.page.tree = await galleryPlan.servedTree(workspaceId, data.page.tree);
    return { kind: 'page', data };
  }

  const redirect = await db.WebsitePageRedirect.findOne({ where: { websiteId: website.id, fromPath: path } });
  if (redirect) {
    return { kind: 'redirect', to: redirect.toPath, statusCode: redirect.statusCode || 301 };
  }

  throw new NotFoundError('Page');
}

module.exports = {
  normalizePath,
  RESERVED_PAGE_SEGMENTS,
  createWebsite,
  listWebsites,
  getWebsite,
  updateWebsite,
  deleteWebsite,
  createPage,
  listPages,
  getPage,
  updatePage,
  withLookVersion,
  editPageTree,
  deletePage,
  publishWebsite,
  listRevisions,
  rollbackToRevision,
  getPublishedPageForStore,
};
