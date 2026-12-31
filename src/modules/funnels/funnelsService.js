'use strict';

const crypto = require('crypto');
const db = require('../../db/models');
const { scoped } = require('../../core/utils/scopedRepository');
const { NotFoundError, ConflictError, ValidationError, AppError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const { clientIp } = require('../../core/middleware/clientIp');
const logger = require('../../core/utils/logger');
const slugify = require('../../core/utils/slugify');
const orderService = require('../orders/orderService');
const storePickup = require('../shipping/storePickup');
const {
  validateStepData,
  validateGraph,
  resolveEntry,
  isTerminalStep,
  OFFER_STEP_TYPES,
  EMPTY_TREE,
} = require('./funnelGraph');
const { conditionProblem, pickNextEdge } = require('./funnelRouting');
const { assertBumpOfferUsable, bumpProblem, loadBumpOffer, presentBump } = require('../checkout/orderBump');
const funnelOfferMerge = require('./funnelOfferMerge');
const { versionOf, assertNotNewer } = require('../pages/draftVersion');
const entitlements = require('../billing/entitlementsService');

const Op = db.Sequelize.Op;

/**
 * Funnel engine. Staff CRUD + a page-engine-style
 * draft/publish/revision/rollback lifecycle over the funnel graph
 * (funnel -> steps -> edges), plus a public runtime that walks a visitor
 * through the frozen published snapshot one step at a time.
 *
 * Draft/publish separation is absolute, exactly as in `pagesService`: staff
 * edits only ever touch the working step/edge rows; the runtime reads only
 * `FunnelRevision.snapshot` of the funnel's current `publishedRevisionId`.
 * Publishing writes a new numbered revision; rollback just repoints the
 * pointer.
 */

// --- helpers --------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One-time deep copy — the copy shares no reference with the source, so a
// later edit to one funnel can never reach the other.
function deepClone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

async function ensureUniqueSubdomain(base) {
  let root = slugify(base).replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
  // A name with no Latin letters (an Arabic one) leaves nothing: plain "funnel", numbered below.
  if (root.length < 3) root = root ? `${root}-funnel` : 'funnel';
  root = root.slice(0, 55);
  let candidate = root;
  let n = 1;
  // subdomain is globally unique, so this is not workspace-scoped.
  while (await db.Funnel.findOne({ where: { subdomain: candidate }, attributes: ['id'] })) {
    candidate = `${root}-${++n}`;
  }
  return candidate;
}

async function loadFunnel(workspaceId, funnelId, transaction) {
  return scoped(db.Funnel, workspaceId).findByPkOrThrow(funnelId, transaction ? { transaction } : {});
}

async function loadStep(workspaceId, funnelId, stepId, transaction, lock) {
  const step = await db.FunnelStep.findOne({
    where: { id: stepId, funnelId, workspaceId },
    ...(transaction ? { transaction } : {}),
    ...(lock ? { lock } : {}),
  });
  if (!step) throw new NotFoundError('FunnelStep');
  return step;
}

async function loadEdge(workspaceId, funnelId, edgeId, transaction) {
  const edge = await db.FunnelEdge.findOne({
    where: { id: edgeId, funnelId, workspaceId },
    ...(transaction ? { transaction } : {}),
  });
  if (!edge) throw new NotFoundError('FunnelEdge');
  return edge;
}

async function assertOfferUsable(workspaceId, offerId) {
  const offer = await db.Offer.findOne({ where: { id: offerId, workspaceId, status: 'active' }, attributes: ['id'] });
  if (!offer) {
    throw new ValidationError([{ field: 'offerId', message: 'Offer not found or not active in this workspace' }]);
  }
}

function toSnapshotSteps(stepRows) {
  return stepRows.map((s) => ({
    // The step row it was published from: its scripts are kept under it (customCode/pageScripts.js).
    id: s.id,
    key: s.key,
    stepType: s.stepType,
    name: s.name,
    builderData: s.builderData,
    offerId: s.offerId,
    // Only a checkout step has a form to offer a bump on.
    bumpOfferId: s.stepType === 'checkout' ? s.bumpOfferId || null : null,
    seo: s.seo || {},
  }));
}

/** A bump offer belongs on a checkout step only (422 elsewhere). */
function assertBumpStepType(stepType) {
  if (stepType !== 'checkout') {
    throw new ValidationError([{ field: 'bumpOfferId', message: 'Only a checkout step can offer an order bump' }]);
  }
}

function toSnapshotEdges(edgeRows) {
  return edgeRows.map((e) => ({
    fromStepKey: e.fromStepKey,
    toStepKey: e.toStepKey,
    condition: e.condition || null,
    priority: e.priority,
  }));
}

// --- funnels -----------------------------------------------------------

/**
 * A new funnel counts against the plan's funnels a month
 * (billing/entitlementsService.recordFunnelCreation), in the same
 * transaction as its insert: refused with 403 PLAN_LIMIT_REACHED past the
 * limit, and recorded for good otherwise — deleting it later does not give
 * the month's allowance back.
 */
async function createFunnel(workspaceId, data, req) {
  const subdomain = await ensureUniqueSubdomain(data.subdomain || data.name);
  return db.sequelize.transaction(async (t) => {
    const id = crypto.randomUUID();
    await entitlements.recordFunnelCreation(workspaceId, id, 'create', { transaction: t });
    const funnel = await scoped(db.Funnel, workspaceId).create({ id, name: data.name, subdomain, status: 'draft' }, { transaction: t });
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'funnel.create',
      entityType: 'Funnel',
      entityId: funnel.id,
      after: funnel.toJSON(),
      req,
      transaction: t,
    });
    return funnel;
  });
}

/** Every funnel with how many steps it has (`stepCount`), so the list asks once and not once per funnel. */
async function listFunnels(workspaceId) {
  const [funnels, counts] = await Promise.all([
    db.Funnel.findAll({ where: { workspaceId }, order: [['createdAt', 'ASC']] }),
    db.FunnelStep.findAll({
      where: { workspaceId },
      attributes: ['funnelId', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'steps']],
      group: ['funnelId'],
      raw: true,
    }),
  ]);
  const stepsOf = new Map(counts.map((row) => [row.funnelId, Number(row.steps)]));
  return funnels.map((funnel) => ({ ...funnel.toJSON(), stepCount: stepsOf.get(funnel.id) || 0 }));
}

async function getFunnel(workspaceId, funnelId) {
  const funnel = await loadFunnel(workspaceId, funnelId);
  const steps = await db.FunnelStep.findAll({ where: { workspaceId, funnelId }, order: [['createdAt', 'ASC']] });
  const edges = await db.FunnelEdge.findAll({
    where: { workspaceId, funnelId },
    order: [['priority', 'DESC'], ['createdAt', 'ASC']],
  });
  let publishedRevision = null;
  if (funnel.publishedRevisionId) {
    const rev = await db.FunnelRevision.findOne({
      where: { id: funnel.publishedRevisionId, funnelId },
      attributes: ['id', 'revisionNumber', 'note', 'createdAt'],
    });
    if (rev) publishedRevision = rev;
  }
  return { funnel, steps: steps.map(withDraftVersion), edges, publishedRevision };
}

/** A step with which draft of its page it holds (pages/draftVersion.js), for the editor to give back with its next save. */
const withDraftVersion = (step) => ({ ...step.toJSON(), draftVersion: versionOf(step.builderData) });

async function updateFunnel(workspaceId, funnelId, data, req) {
  const funnel = await loadFunnel(workspaceId, funnelId);
  const before = funnel.toJSON();
  const patch = {};
  if (data.name !== undefined) patch.name = data.name;
  // A new link: the old one stops answering (SPEC §9.7). Links are unique across stores.
  if (data.subdomain !== undefined && data.subdomain !== funnel.subdomain) {
    const taken = await db.Funnel.findOne({ where: { subdomain: data.subdomain }, attributes: ['id'] });
    if (taken) throw new AppError('FUNNEL_SUBDOMAIN_TAKEN', 'This link is already used by another funnel', 409, [{ field: 'subdomain', message: 'This link is taken' }]);
    patch.subdomain = data.subdomain;
  }
  await funnel.update(patch);
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.update',
    entityType: 'Funnel',
    entityId: funnel.id,
    before,
    after: funnel.toJSON(),
    req,
  });
  return funnel;
}

const COPY_SUFFIX = ' (copy)';

/**
 * Duplicate a funnel into a brand-new draft in the same workspace.
 *
 * Steps and edges are copied verbatim, `key` included: keys are unique per
 * funnel rather than globally, so keeping them means every copied edge still
 * points at the step it pointed at in the source and the graph needs no
 * remapping. Revisions are deliberately NOT copied — the copy has never been
 * published, so it starts at `draft` with no `publishedRevisionId`, no
 * history, and its own free subdomain. The runtime therefore can't reach it
 * until someone publishes it, which is the point of duplicating.
 */
async function duplicateFunnel(workspaceId, funnelId, data, req) {
  const source = await loadFunnel(workspaceId, funnelId);
  const name = data.name || `${source.name.slice(0, 200 - COPY_SUFFIX.length)}${COPY_SUFFIX}`;
  // Resolved before the transaction opens, exactly as createFunnel does — the
  // subdomain is globally unique, so it can't be checked workspace-scoped.
  const subdomain = await ensureUniqueSubdomain(data.subdomain || name);

  return db.sequelize.transaction(async (t) => {
    const stepRows = await db.FunnelStep.findAll({
      where: { workspaceId, funnelId },
      order: [['createdAt', 'ASC']],
      transaction: t,
    });
    const edgeRows = await db.FunnelEdge.findAll({
      where: { workspaceId, funnelId },
      order: [['priority', 'DESC'], ['createdAt', 'ASC']],
      transaction: t,
    });

    // A copy is a new funnel: it counts against the plan's funnels a month.
    const id = crypto.randomUUID();
    await entitlements.recordFunnelCreation(workspaceId, id, 'duplicate', { transaction: t });
    const funnel = await scoped(db.Funnel, workspaceId).create(
      { id, name, subdomain, status: 'draft', publishedRevisionId: null },
      { transaction: t }
    );

    const steps = [];
    for (const s of stepRows) {
      steps.push(
        await db.FunnelStep.create(
          {
            workspaceId,
            funnelId: funnel.id,
            key: s.key,
            stepType: s.stepType,
            name: s.name,
            builderData: deepClone(s.builderData),
            // Offers are workspace-scoped, so the copy's step sells the same
            // one the source did (and offers the same bump).
            offerId: s.offerId,
            bumpOfferId: s.bumpOfferId,
            // abTestExperimentId is intentionally not carried over: an
            // experiment belongs to the step it was set up on.
            seo: deepClone(s.seo) || {},
          },
          { transaction: t }
        )
      );
    }

    const edges = [];
    for (const e of edgeRows) {
      edges.push(
        await db.FunnelEdge.create(
          {
            workspaceId,
            funnelId: funnel.id,
            fromStepKey: e.fromStepKey,
            toStepKey: e.toStepKey,
            condition: deepClone(e.condition),
            priority: e.priority,
          },
          { transaction: t }
        )
      );
    }

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'funnel.duplicate',
      entityType: 'Funnel',
      entityId: funnel.id,
      after: funnel.toJSON(),
      metadata: { sourceFunnelId: source.id, stepCount: steps.length, edgeCount: edges.length },
      req,
      transaction: t,
    });

    return { funnel, steps: steps.map(withDraftVersion), edges };
  });
}

async function deleteFunnel(workspaceId, funnelId, req) {
  const funnel = await loadFunnel(workspaceId, funnelId);
  const before = funnel.toJSON();
  // steps / edges / revisions / sessions cascade via FK.
  await funnel.destroy();
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.delete',
    entityType: 'Funnel',
    entityId: funnelId,
    before,
    req,
  });
  return { deleted: true };
}

// --- steps ------------------------------------------------------------

async function createStep(workspaceId, funnelId, data, req) {
  await loadFunnel(workspaceId, funnelId);
  const builderData = data.builderData !== undefined ? data.builderData : EMPTY_TREE;
  validateStepData(builderData, { label: `step "${data.key}"` });
  if (data.offerId) await assertOfferUsable(workspaceId, data.offerId);
  if (data.bumpOfferId) {
    assertBumpStepType(data.stepType);
    await assertBumpOfferUsable(workspaceId, data.bumpOfferId, 'bumpOfferId');
  }

  const clash = await db.FunnelStep.findOne({ where: { funnelId, key: data.key }, attributes: ['id'] });
  if (clash) throw new ConflictError(`A step with key "${data.key}" already exists in this funnel`, 'FUNNEL_STEP_KEY_TAKEN');

  const step = await db.FunnelStep.create({
    workspaceId,
    funnelId,
    key: data.key,
    stepType: data.stepType,
    name: data.name,
    builderData,
    offerId: data.offerId || null,
    bumpOfferId: data.bumpOfferId || null,
    seo: data.seo || {},
  });
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.step.create',
    entityType: 'FunnelStep',
    entityId: step.id,
    after: step.toJSON(),
    req,
  });
  return step;
}

async function listSteps(workspaceId, funnelId) {
  await loadFunnel(workspaceId, funnelId);
  return db.FunnelStep.findAll({ where: { workspaceId, funnelId }, order: [['createdAt', 'ASC']] });
}

async function getStep(workspaceId, funnelId, stepId) {
  await loadFunnel(workspaceId, funnelId);
  return loadStep(workspaceId, funnelId, stepId);
}

async function updateStep(workspaceId, funnelId, stepId, data, req) {
  await loadFunnel(workspaceId, funnelId);
  return db.sequelize.transaction((t) => saveStep(workspaceId, funnelId, stepId, data, req, t));
}

async function saveStep(workspaceId, funnelId, stepId, data, req, t) {
  // A page is saved over the one it was made from: of two at once, the second waits and is checked.
  const step = await loadStep(workspaceId, funnelId, stepId, t, data.builderData !== undefined && t.LOCK.UPDATE);
  const before = step.toJSON();

  const patch = {};
  if (data.stepType !== undefined) patch.stepType = data.stepType;
  if (data.name !== undefined) patch.name = data.name;
  if (data.seo !== undefined) patch.seo = data.seo;
  if (data.builderData !== undefined) {
    assertNotNewer(data.draftVersion, before.builderData, data.builderData, 'The page was changed somewhere else', 'PAGE_CHANGED');
    validateStepData(data.builderData, { label: `step "${step.key}"` });
    patch.builderData = data.builderData;
    // A copied "HTML code" section gets its own copy of the code (customCode/htmlBlocks.js).
    await require('../customCode/htmlBlocks').keepCopies(workspaceId, data.builderData, { transaction: t });
  }
  if (data.offerId !== undefined) {
    if (data.offerId) await assertOfferUsable(workspaceId, data.offerId);
    patch.offerId = data.offerId; // null clears it
  }
  const stepType = patch.stepType || step.stepType;
  if (data.bumpOfferId) {
    assertBumpStepType(stepType);
    await assertBumpOfferUsable(workspaceId, data.bumpOfferId, 'bumpOfferId');
    patch.bumpOfferId = data.bumpOfferId;
  } else if (data.bumpOfferId === null || (stepType !== 'checkout' && step.bumpOfferId)) {
    // Cleared, or the step stopped being a checkout: no form, no bump.
    patch.bumpOfferId = null;
  }

  await step.update(patch, { transaction: t });
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.step.update',
    entityType: 'FunnelStep',
    entityId: step.id,
    before,
    after: step.toJSON(),
    req,
    transaction: t,
  });
  return step;
}

async function deleteStep(workspaceId, funnelId, stepId, req) {
  return db.sequelize.transaction(async (t) => {
    await scoped(db.Funnel, workspaceId).findByPkOrThrow(funnelId, { transaction: t });
    const step = await db.FunnelStep.findOne({ where: { id: stepId, funnelId, workspaceId }, transaction: t });
    if (!step) throw new NotFoundError('FunnelStep');
    const before = step.toJSON();

    // Draft edges that touch this step key would otherwise dangle.
    await db.FunnelEdge.destroy({
      where: { funnelId, workspaceId, [Op.or]: [{ fromStepKey: step.key }, { toStepKey: step.key }] },
      transaction: t,
    });
    await step.destroy({ transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'funnel.step.delete',
      entityType: 'FunnelStep',
      entityId: stepId,
      before,
      req,
      transaction: t,
    });
    return { deleted: true };
  });
}

// --- edges ----------------------------------------------------------

async function stepKeySet(workspaceId, funnelId, transaction) {
  const rows = await db.FunnelStep.findAll({
    where: { workspaceId, funnelId },
    attributes: ['key'],
    ...(transaction ? { transaction } : {}),
  });
  return new Set(rows.map((r) => r.key));
}

async function createEdge(workspaceId, funnelId, data, req) {
  await loadFunnel(workspaceId, funnelId);
  const keys = await stepKeySet(workspaceId, funnelId);

  const problems = [];
  if (!keys.has(data.fromStepKey)) {
    problems.push({ field: 'fromStepKey', message: `No step with key "${data.fromStepKey}" in this funnel` });
  }
  if (!keys.has(data.toStepKey)) {
    problems.push({ field: 'toStepKey', message: `No step with key "${data.toStepKey}" in this funnel` });
  }
  const condProblem = conditionProblem(data.condition);
  if (condProblem) problems.push({ field: 'condition', message: condProblem });
  if (problems.length) throw new ValidationError(problems, 'Invalid edge');

  const edge = await db.FunnelEdge.create({
    workspaceId,
    funnelId,
    fromStepKey: data.fromStepKey,
    toStepKey: data.toStepKey,
    condition: data.condition === undefined ? null : data.condition,
    priority: data.priority || 0,
  });
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.edge.create',
    entityType: 'FunnelEdge',
    entityId: edge.id,
    after: edge.toJSON(),
    req,
  });
  return edge;
}

async function listEdges(workspaceId, funnelId) {
  await loadFunnel(workspaceId, funnelId);
  return db.FunnelEdge.findAll({
    where: { workspaceId, funnelId },
    order: [['priority', 'DESC'], ['createdAt', 'ASC']],
  });
}

async function updateEdge(workspaceId, funnelId, edgeId, data, req) {
  await loadFunnel(workspaceId, funnelId);
  const edge = await loadEdge(workspaceId, funnelId, edgeId);
  const before = edge.toJSON();

  const keys = await stepKeySet(workspaceId, funnelId);
  const problems = [];
  const patch = {};
  if (data.fromStepKey !== undefined) {
    if (!keys.has(data.fromStepKey)) problems.push({ field: 'fromStepKey', message: `No step with key "${data.fromStepKey}"` });
    patch.fromStepKey = data.fromStepKey;
  }
  if (data.toStepKey !== undefined) {
    if (!keys.has(data.toStepKey)) problems.push({ field: 'toStepKey', message: `No step with key "${data.toStepKey}"` });
    patch.toStepKey = data.toStepKey;
  }
  if (data.condition !== undefined) {
    const condProblem = conditionProblem(data.condition);
    if (condProblem) problems.push({ field: 'condition', message: condProblem });
    patch.condition = data.condition;
  }
  if (data.priority !== undefined) patch.priority = data.priority;
  if (problems.length) throw new ValidationError(problems, 'Invalid edge');

  await edge.update(patch);
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.edge.update',
    entityType: 'FunnelEdge',
    entityId: edge.id,
    before,
    after: edge.toJSON(),
    req,
  });
  return edge;
}

async function deleteEdge(workspaceId, funnelId, edgeId, req) {
  await loadFunnel(workspaceId, funnelId);
  const edge = await loadEdge(workspaceId, funnelId, edgeId);
  const before = edge.toJSON();
  await edge.destroy();
  await recordAudit({
    workspaceId,
    actorUserId: req.user.id,
    action: 'funnel.edge.delete',
    entityType: 'FunnelEdge',
    entityId: edgeId,
    before,
    req,
  });
  return { deleted: true };
}

// --- publish / revisions / rollback --------------------------------

async function publishFunnel(workspaceId, funnelId, userId, note, req) {
  return db.sequelize.transaction(async (t) => {
    const funnel = await db.Funnel.findOne({
      where: { id: funnelId, workspaceId },
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    if (!funnel) throw new NotFoundError('Funnel');

    const stepRows = await db.FunnelStep.findAll({
      where: { workspaceId, funnelId },
      order: [['createdAt', 'ASC']],
      transaction: t,
    });
    const edgeRows = await db.FunnelEdge.findAll({
      where: { workspaceId, funnelId },
      order: [['priority', 'DESC'], ['createdAt', 'ASC']],
      transaction: t,
    });

    // A countdown's "N hours" becomes a fixed date the first time it goes live (pages/countdownDeadline.js).
    const redrafted = [];
    for (const row of stepRows) {
      const stamped = require('../pages/countdownDeadline').stampCountdowns(row.builderData);
      if (!stamped.changed) continue;
      await row.update({ builderData: stamped.tree }, { transaction: t });
      redrafted.push({ id: row.id, key: row.key, builderData: row.builderData, draftVersion: versionOf(row.builderData) });
    }
    // …and on the pages of the split tests running on it (splitTestCountdowns.js).
    await require('./splitTestCountdowns').stampRunning(workspaceId, funnelId, t);
    const steps = toSnapshotSteps(stepRows);
    // Linked saved sections are frozen with the saved section's current content, as a website publish does.
    for (const step of steps) {
      step.builderData = await require('../savedSections/savedSectionsService').resolveLinkedSections(workspaceId, step.builderData, {
        transaction: t,
        stampCountdowns: true,
        funnelId,
      });
      // Each "HTML code" section goes live with its code as it is now (customCode/htmlBlocks.js).
      step.builderData = await require('../customCode/htmlBlocks').stampForPublish(workspaceId, step.builderData, { transaction: t });
    }
    const edges = toSnapshotEdges(edgeRows);

    const problems = validateGraph(steps, edges, { requireContent: true });
    edges.forEach((e, i) => {
      const p = conditionProblem(e.condition);
      if (p) problems.push({ field: `edges[${i}].condition`, message: p });
    });
    for (const s of steps) {
      if (OFFER_STEP_TYPES.has(s.stepType) && s.offerId) {
        const offer = await db.Offer.findOne({
          where: { id: s.offerId, workspaceId, status: 'active' },
          attributes: ['id'],
          transaction: t,
        });
        if (!offer) {
          problems.push({ field: `steps.${s.key}.offerId`, message: `Offer for step "${s.key}" not found or not active` });
        }
      }
      if (s.bumpOfferId) {
        if (bumpProblem(await loadBumpOffer(workspaceId, s.bumpOfferId, t))) {
          problems.push({
            field: `steps.${s.key}.bumpOfferId`,
            message: `The order bump on step "${s.key}" can no longer be offered (archived, unpriced or asks the shopper for details or a choice)`,
          });
        }
      }
    }
    // Everything it sells is priced in the funnel's currency (funnelCurrency.js).
    problems.push(...(await require('./funnelCurrency').publishProblems(workspaceId, funnel, steps, t)));
    if (problems.length) {
      throw new ValidationError(problems, 'Funnel cannot be published yet — fix the issues below');
    }

    const { entryKey } = resolveEntry(steps, edges);

    const maxRow = await db.FunnelRevision.findOne({
      where: { funnelId },
      order: [['revisionNumber', 'DESC']],
      attributes: ['revisionNumber'],
      transaction: t,
    });
    const revisionNumber = (maxRow ? maxRow.revisionNumber : 0) + 1;

    const snapshot = {
      funnel: { id: funnel.id, name: funnel.name, subdomain: funnel.subdomain },
      entryKey,
      steps,
      edges,
    };

    const revision = await db.FunnelRevision.create(
      { workspaceId, funnelId, revisionNumber, snapshot, publishedByUserId: userId, note: note || null },
      { transaction: t }
    );

    await funnel.update({ status: 'published', publishedRevisionId: revision.id }, { transaction: t });
    await require('../customCode/htmlBlocks').dropUnused(workspaceId, { transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: userId,
      action: 'funnel.publish',
      entityType: 'Funnel',
      entityId: funnel.id,
      after: { revisionId: revision.id, revisionNumber, stepCount: steps.length },
      metadata: { revisionNumber },
      req,
      transaction: t,
    });

    return { funnel, revision, steps: redrafted };
  });
}

async function listRevisions(workspaceId, funnelId) {
  await loadFunnel(workspaceId, funnelId);
  const revisions = await db.FunnelRevision.findAll({
    where: { workspaceId, funnelId },
    order: [['revisionNumber', 'DESC']],
    attributes: ['id', 'revisionNumber', 'note', 'publishedByUserId', 'createdAt', 'snapshot'],
  });
  return revisions.map((r) => ({
    id: r.id,
    revisionNumber: r.revisionNumber,
    note: r.note,
    publishedByUserId: r.publishedByUserId,
    createdAt: r.createdAt,
    stepCount: Array.isArray(r.snapshot && r.snapshot.steps) ? r.snapshot.steps.length : 0,
  }));
}

async function rollbackToRevision(workspaceId, funnelId, revisionId, userId, req) {
  return db.sequelize.transaction(async (t) => {
    const funnel = await db.Funnel.findOne({
      where: { id: funnelId, workspaceId },
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    if (!funnel) throw new NotFoundError('Funnel');

    const revision = await db.FunnelRevision.findOne({
      where: { id: revisionId, funnelId, workspaceId },
      transaction: t,
    });
    if (!revision) throw new NotFoundError('FunnelRevision');

    await funnel.update({ status: 'published', publishedRevisionId: revision.id }, { transaction: t });

    await recordAudit({
      workspaceId,
      actorUserId: userId,
      action: 'funnel.rollback',
      entityType: 'Funnel',
      entityId: funnel.id,
      after: { revisionId: revision.id, revisionNumber: revision.revisionNumber },
      metadata: { rolledBackToRevision: revision.revisionNumber },
      req,
      transaction: t,
    });

    return { funnel, revision };
  });
}

async function setStatus(workspaceId, funnelId, targetStatus, userId, req) {
  const funnel = await loadFunnel(workspaceId, funnelId);
  if (!funnel.publishedRevisionId) {
    throw new ConflictError('Publish this funnel before pausing or resuming it', 'FUNNEL_NOT_PUBLISHED');
  }
  await funnel.update({ status: targetStatus });
  await recordAudit({
    workspaceId,
    actorUserId: userId,
    action: targetStatus === 'paused' ? 'funnel.pause' : 'funnel.resume',
    entityType: 'Funnel',
    entityId: funnel.id,
    after: { status: targetStatus },
    req,
  });
  return funnel;
}

const pauseFunnel = (workspaceId, funnelId, userId, req) => setStatus(workspaceId, funnelId, 'paused', userId, req);
const resumeFunnel = (workspaceId, funnelId, userId, req) => setStatus(workspaceId, funnelId, 'published', userId, req);

// --- public runtime -------------------------------------------------

// The runtime's 404/422s carry their own codes, so the storefront can tell a
// dead link from a vanished step or offer. Statuses and messages are the same
// as before, when these were the generic NOT_FOUND / VALIDATION_ERROR.
const funnelNotFound = () => new AppError('FUNNEL_NOT_FOUND', 'Funnel not found', 404);
const sessionNotFound = () => new AppError('FUNNEL_SESSION_NOT_FOUND', 'FunnelSession not found', 404);
const stepNotFound = () => new AppError('FUNNEL_STEP_NOT_FOUND', 'Step not found', 404);
const offerUnavailable = (resource) => new AppError('FUNNEL_OFFER_UNAVAILABLE', `${resource} not found`, 404);

function renderStepData(snapshot, stepKey) {
  const step = (snapshot.steps || []).find((s) => s.key === stepKey);
  if (!step) throw stepNotFound();
  return { id: step.id || null, key: step.key, name: step.name, stepType: step.stepType, tree: step.builderData, seo: step.seo || {} };
}

async function resolveStepPayload(workspaceId, snapshot, stepKey, session = null) {
  const step = (snapshot.steps || []).find((s) => s.key === stepKey);
  if (!step) throw stepNotFound();
  const payload = { step: renderStepData(snapshot, stepKey) };
  // The checkout step's order bump, when it has one that can still be sold.
  if (step.stepType === 'checkout' && step.bumpOfferId) {
    payload.bump = await presentBump(workspaceId, step.bumpOfferId);
  }
  if (OFFER_STEP_TYPES.has(step.stepType) && step.offerId) {
    // An archived offer (e.g. its product was archived) isn't shown; accepting
    // it would fail anyway (createFollowOnOrder also requires 'active').
    const offer = await db.Offer.findOne({
      where: { id: step.offerId, workspaceId, status: 'active' },
      include: [{ model: db.OfferVariant, as: 'lines' }],
    });
    if (offer) {
      payload.offer = {
        id: offer.id,
        name: offer.name,
        priceAmount: offer.priceAmount,
        currency: offer.currency,
        badge: offer.badge,
        // So the step reads this one product, not the catalogue, for its photo and options.
        productId: offer.productId,
        lines: (offer.lines || []).map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
        // The real countdown (offers/offerCountdown.js): from when the session reached this step.
        countdownMinutes: offer.countdownMinutes || null,
        expiresAt: session ? require('../offers/offerCountdown').deadline(offer, session.updatedAt) : null,
      };
    }
  }
  // A split test on this step swaps in the visitor's variant (splitTests.js).
  return session ? require('./splitTests').applyToPayload(workspaceId, payload, session) : payload;
}

function publicSession(session) {
  return {
    id: session.id,
    currentStepKey: session.currentStepKey,
    path: session.path,
    status: session.status,
    orderId: session.orderId,
  };
}

const stepExists = (snapshot, stepKey) => (snapshot.steps || []).some((s) => s.key === stepKey);

/**
 * Republishing a funnel can delete the step a live session is sitting on. The
 * visitor is then mid-journey on a page that no longer exists, so put them
 * back at the funnel's entry instead of answering "Step not found". Their
 * path is cleared with it: every key in it may be gone too.
 */
async function resetSessionToEntry(session, snapshot, transaction) {
  const entryKey = snapshot.entryKey;
  if (!entryKey || !stepExists(snapshot, entryKey)) throw stepNotFound();
  logger.warn(
    `funnel session ${session.id}: step "${session.currentStepKey}" is no longer in the published revision — restarting at "${entryKey}"`
  );
  session.currentStepKey = entryKey;
  session.path = [];
  await session.save(transaction ? { transaction } : undefined);
  return session;
}

async function loadPublishedSnapshot(workspaceId, funnelId, transaction) {
  const funnel = await db.Funnel.findOne({
    where: { id: funnelId, workspaceId },
    ...(transaction ? { transaction } : {}),
  });
  if (!funnel) throw funnelNotFound();
  if (funnel.status === 'paused') {
    throw new AppError('FUNNEL_PAUSED', 'This funnel is not currently available', 410);
  }
  if (funnel.status !== 'published' || !funnel.publishedRevisionId) throw funnelNotFound();
  const revision = await db.FunnelRevision.findOne({
    where: { id: funnel.publishedRevisionId, funnelId: funnel.id },
    ...(transaction ? { transaction } : {}),
  });
  if (!revision) throw funnelNotFound();
  return { funnel, snapshot: revision.snapshot || {} };
}

/** Whether the visitor may go on to the offers after the order this session already placed. */
async function stillBuying(workspaceId, snapshot, session, transaction = undefined) {
  const step = (snapshot.steps || []).find((s) => s.key === session.currentStepKey);
  const offer = step && step.offerId ? await db.Offer.findOne({ where: { id: step.offerId, workspaceId }, attributes: ['id', 'countdownMinutes'], transaction }) : null;
  const order = await db.Order.findOne({ where: { id: session.orderId, workspaceId }, transaction });
  return funnelOfferMerge.orderTakesOffers(workspaceId, order, offer, transaction);
}

async function startSession(workspaceId, funnelRef, body) {
  const where = { workspaceId };
  if (UUID_RE.test(funnelRef)) where.id = funnelRef;
  else where.subdomain = funnelRef;

  let funnelLookup = await db.Funnel.findOne({ where });
  if (!funnelLookup) throw funnelNotFound();
  // A visitor from a redirected country gets the other funnel (geoRedirects.js).
  const redirected = await require('./geoRedirects').redirectTarget(workspaceId, funnelLookup.id, body.country);
  if (redirected) funnelLookup = redirected;

  const { funnel, snapshot } = await loadPublishedSnapshot(workspaceId, funnelLookup.id);

  let session = await db.FunnelSession.findOne({
    where: { workspaceId, funnelId: funnel.id, visitorId: body.visitorId, status: 'active' },
    order: [['createdAt', 'DESC']],
  });
  // A visitor who bought and left before the end comes back to a new journey, not to the offers after that order.
  if (session && session.orderId && !(await stillBuying(workspaceId, snapshot, session))) {
    // `silent`: the offer's countdown runs from the row's last move, and a tab may still be open on it.
    await session.update({ status: 'abandoned' }, { silent: true });
    session = null;
  }
  if (!session) {
    session = await db.FunnelSession.create({
      workspaceId,
      funnelId: funnel.id,
      visitorId: body.visitorId,
      currentStepKey: snapshot.entryKey,
      path: [],
      attribution: body.attribution || {},
      status: 'active',
    });
  }

  // Only 'active' sessions are resumed above, so a completed visitor always
  // starts a fresh journey. A resumed one may still be sitting on a step a
  // republish removed.
  if (!stepExists(snapshot, session.currentStepKey)) {
    await resetSessionToEntry(session, snapshot);
  }

  const payload = await resolveStepPayload(workspaceId, snapshot, session.currentStepKey, session);
  return {
    funnel: publicFunnel(funnel),
    session: publicSession(session),
    ...payload,
  };
}

/** What a step page shows of the funnel: its own icon, title and currency (funnels/geoRedirects.js). */
function publicFunnel(funnel) {
  return {
    id: funnel.id,
    name: funnel.name,
    subdomain: funnel.subdomain,
    settings: require('./geoRedirects').resolveSettings(funnel),
  };
}

async function getSessionStep(workspaceId, funnelId, sessionId) {
  const session = await db.FunnelSession.findOne({ where: { id: sessionId, funnelId, workspaceId } });
  if (!session) throw sessionNotFound();
  const { funnel, snapshot } = await loadPublishedSnapshot(workspaceId, funnelId);

  if (session.status === 'completed') {
    // Still serve the step it finished on — that page is the thank-you the
    // visitor is looking at, and refreshing it must not blank it. Nothing to
    // render (or to resume) if a republish removed that step.
    if (!stepExists(snapshot, session.currentStepKey)) return { done: true, funnel: publicFunnel(funnel), session: publicSession(session) };
    const finishedPayload = await resolveStepPayload(workspaceId, snapshot, session.currentStepKey, session);
    return { done: true, funnel: publicFunnel(funnel), session: publicSession(session), ...finishedPayload };
  }

  if (!stepExists(snapshot, session.currentStepKey)) {
    await resetSessionToEntry(session, snapshot);
  }
  const payload = await resolveStepPayload(workspaceId, snapshot, session.currentStepKey, session);
  // An offer that can no longer be taken after this order is not shown, as an archived one isn't.
  if (payload.offer && session.orderId && !(await stillBuying(workspaceId, snapshot, session))) delete payload.offer;
  // Whether accepting this offer joins the checkout order (funnelOfferMerge) — the card says so.
  if (payload.offer) payload.offerJoinsOrder = await funnelOfferMerge.offerJoinsOrder(workspaceId, session);
  return { funnel: publicFunnel(funnel), session: publicSession(session), ...payload };
}

/**
 * Creates the follow-on order for an accepted upsell/downsell through the
 * shared order engine (server-side pricing, transactional inventory,
 * idempotency) and reuses the original order's customer and address.
 *
 * It is always cash on delivery. After a COD order that is the same method;
 * after an order paid online there is no second payment page to send the
 * shopper to mid-funnel, and copying 'card' would create an unpaid card order
 * nothing ever charges — so the add-on is collected on delivery, riding the
 * same parcel's COD amount when the waybill allows.
 * Runs inside the caller's transaction, so the order and the session move that
 * routes the visitor past the offer commit together or not at all — a failure
 * after the order was created must never leave a charged visitor on a session
 * that never advanced. The caller links it via `linked_from_order_id`.
 */
async function createFollowOnOrder(workspaceId, funnelId, step, session, req, transaction, variantId = null) {
  if (!session.orderId) {
    throw new AppError('FUNNEL_OFFER_NEEDS_ORDER', 'Cannot accept this offer', 422, [
      { field: 'session', message: 'This upsell has no prior order to attach to — the visitor must complete checkout first' },
    ]);
  }
  const original = await db.Order.findOne({ where: { id: session.orderId, workspaceId }, transaction });
  if (!original) throw offerUnavailable('Order');

  const offer = await db.Offer.findOne({
    where: { id: step.offerId, workspaceId, status: 'active' },
    include: [{ model: db.OfferVariant, as: 'lines' }],
    transaction,
  });
  if (!offer || (offer.lines || []).length === 0) throw offerUnavailable('Offer');
  // Its countdown ran out (the session has stayed on this step since it began).
  const countdown = require('../offers/offerCountdown');
  countdown.assertOpen(offer, session.updatedAt, countdown.funnelOfferExpired);
  // The order it would follow was cancelled, or is no longer a fresh purchase.
  if (!(await funnelOfferMerge.orderTakesOffers(workspaceId, original, offer, transaction))) throw countdown.funnelOfferExpired();

  const { order } = await orderService.createOrder(
    workspaceId,
    {
      // In the variant the shopper chose (offers/offerVariantChoice.js).
      items: [await require('../offers/offerVariantChoice').offerLineFor(offer, variantId, transaction)],
      contact: original.contactSnapshot,
      shippingAddress: original.shippingAddressSnapshot || undefined,
      // Collected with the order it follows: a pickup stays a pickup (no address, no fee).
      ...(storePickup.isPickup(original) ? { deliveryMethod: storePickup.METHOD } : {}),
      paymentMethod: 'cod',
      funnelId,
    },
    { user: null, headers: req && req.headers ? req.headers : {}, ip: req ? clientIp(req) : null },
    // The buyer's own accepted add-on to the order they just placed: it
    // shares that order's customer and often its variant, so duplicate_order
    // would flag (or refuse) every upsell. The original order already went
    // through the storefront rules. One purchase split in two: the shopper paid
    // the shipping with the first order, and there is no second pay-per-order fee (Q14).
    { transaction, skipFraudRules: true, shippingOverride: { amount: 0 }, chargeFee: false, source: 'upsell' }
  );
  return { order, originalId: original.id };
}

async function advanceSession(workspaceId, funnelId, sessionId, body, req) {
  const { outcome, fromStepKey } = body;

  const advanced = await db.sequelize.transaction(async (t) => {
    const session = await db.FunnelSession.findOne({
      where: { id: sessionId, funnelId, workspaceId },
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    if (!session) throw sessionNotFound();

    // A stale tab, a double-submitted button or a replayed request: the client
    // names the step it produced this outcome on, and the session has since
    // moved past it. Applying it would route the visitor from somewhere they
    // no longer are, so refuse and change nothing.
    if (fromStepKey && fromStepKey !== session.currentStepKey) {
      throw new AppError(
        'STEP_MISMATCH',
        `This outcome came from step "${fromStepKey}", but the session has already moved to "${session.currentStepKey}"`,
        409
      );
    }

    if (session.status === 'completed') {
      return { done: true, session: publicSession(session) };
    }

    const funnel = await db.Funnel.findOne({ where: { id: funnelId, workspaceId }, transaction: t });
    if (!funnel || !funnel.publishedRevisionId) throw funnelNotFound();
    const revision = await db.FunnelRevision.findOne({
      where: { id: funnel.publishedRevisionId, funnelId },
      transaction: t,
    });
    if (!revision) throw funnelNotFound();

    const snapshot = revision.snapshot || {};
    const steps = snapshot.steps || [];
    const edges = snapshot.edges || [];
    const currentStep = steps.find((s) => s.key === session.currentStepKey);
    if (!currentStep) {
      // A republish removed the step this outcome belongs to. There is nothing
      // left to route from, so restart the visitor at the entry instead of
      // dead-ending them; the outcome is dropped with the step it came from.
      await resetSessionToEntry(session, snapshot, t);
      const restarted = await resolveStepPayload(workspaceId, snapshot, session.currentStepKey, session);
      return { session: publicSession(session), ...restarted };
    }

    // An opt-in step moves on only once the visitor signed up on it (funnelOptIn.js).
    require('./funnelOptIn').assertOptedIn(currentStep, session);

    // Accepted upsell/downsell, in this same transaction so it cannot outlive
    // a failed advance: joined to the checkout order while its offer window is
    // open when the store has turned that on (funnelOfferMerge), else a linked
    // follow-on order as it has always been.
    let followOn = null;
    let accepted = null;
    if (outcome.type === 'accepted_offer' && OFFER_STEP_TYPES.has(currentStep.stepType)) {
      accepted = await funnelOfferMerge.acceptOffer({ workspaceId, funnelId, step: currentStep, session, req, variantId: outcome.variantId }, t);
      if (!accepted) followOn = await createFollowOnOrder(workspaceId, funnelId, currentStep, session, req, t, outcome.variantId);
      // The order that took the offer counts for the variant of this step the visitor saw.
      const took = followOn ? followOn.order : accepted.merged || accepted.followOn;
      if (took) await require('./splitTests').recordOrder(workspaceId, funnelId, session.visitorId, took.id, t, { stepKey: currentStep.key });
    }

    // completed_checkout carries the order just placed on this step. An order
    // paid online only counts once it is paid: the shopper is sent on through
    // the funnel after the payment page, not before. A manual transfer goes on
    // like cash on delivery: the merchant checks the receipt afterwards.
    if (outcome.type === 'completed_checkout' && outcome.orderId) {
      const placed = await db.Order.findOne({
        where: { id: outcome.orderId, workspaceId },
        attributes: ['id', 'paymentMethod', 'financialState', 'cancelledAt'],
        transaction: t,
      });
      if (placed && !['cod', 'bank_transfer'].includes(placed.paymentMethod) && !['paid', 'partially_paid'].includes(placed.financialState)) {
        throw new AppError('FUNNEL_ORDER_NOT_PAID', 'This order has not been paid yet', 409);
      }
    }
    if (outcome.type === 'completed_checkout' && outcome.orderId) {
      const [n] = await db.Order.update(
        { funnelId },
        { where: { id: outcome.orderId, workspaceId }, transaction: t }
      );
      if (n) {
        session.orderId = outcome.orderId;
        // Credit the order to the visitor's variant in the funnel's split tests.
        await require('./splitTests').recordOrder(workspaceId, funnelId, session.visitorId, outcome.orderId, t);
      }
    }

    // The pressed button's tags, on the customer who ordered in this session (funnelTags.js).
    await require('./funnelTags').tagFromOutcome(workspaceId, currentStep, outcome, session, t);

    const outbound = edges.filter((e) => e.fromStepKey === session.currentStepKey);
    const nextEdge = pickNextEdge(outbound, outcome);

    session.path = [...session.path, session.currentStepKey];
    let result;
    if (nextEdge) {
      session.currentStepKey = nextEdge.toStepKey;
      // Landing on a step no edge leaves ends the journey. Complete it here
      // rather than waiting for one more advance that has nowhere to go — but
      // still return the step, because that page is the thank-you the visitor
      // has to see.
      const finished = isTerminalStep(session.currentStepKey, edges);
      if (finished) {
        session.status = 'completed';
        session.completedAt = new Date();
      }
      await session.save({ transaction: t });
      const payload = await resolveStepPayload(workspaceId, snapshot, session.currentStepKey, session);
      if (payload.offer && session.orderId && !(await stillBuying(workspaceId, snapshot, session, t))) delete payload.offer;
      // Whether accepting this offer joins the checkout order (funnelOfferMerge) — the card says so.
      if (payload.offer) payload.offerJoinsOrder = await funnelOfferMerge.offerJoinsOrder(workspaceId, session, t);
      result = { ...(finished ? { done: true } : {}), session: publicSession(session), ...payload };
    } else {
      // No matching outbound edge — the funnel ends here.
      session.status = 'completed';
      session.completedAt = new Date();
      await session.save({ transaction: t });
      result = { done: true, session: publicSession(session) };
    }

    // No offer can follow from here: the order's offer window closes and it
    // goes to the confirmation queue (a no-op unless the merge is on).
    await funnelOfferMerge.afterSessionMove(workspaceId, session, snapshot, t);
    if (accepted && accepted.followOn) result.followOnOrder = accepted.followOn;
    if (accepted && accepted.merged) result.mergedOrder = { ...accepted.merged, addedItemId: accepted.addedItemId };

    if (followOn) {
      await db.Order.update(
        { linkedFromOrderId: followOn.originalId },
        { where: { id: followOn.order.id, workspaceId }, transaction: t }
      );
      result.followOnOrder = {
        id: followOn.order.id,
        orderNumber: followOn.order.orderNumber,
        totalAmount: followOn.order.totalAmount,
        linkedFromOrderId: followOn.originalId,
      };
    }

    return result;
  });
  return advanced;
}

module.exports = {
  ensureUniqueSubdomain,
  createFunnel,
  listFunnels,
  getFunnel,
  updateFunnel,
  duplicateFunnel,
  deleteFunnel,
  withDraftVersion,
  createStep,
  listSteps,
  getStep,
  updateStep,
  deleteStep,
  createEdge,
  listEdges,
  updateEdge,
  deleteEdge,
  publishFunnel,
  listRevisions,
  rollbackToRevision,
  pauseFunnel,
  resumeFunnel,
  startSession,
  getSessionStep,
  advanceSession,
};
