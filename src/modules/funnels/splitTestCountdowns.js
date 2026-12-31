'use strict';

const db = require('../../db/models');
const { stampCountdowns } = require('../pages/countdownDeadline');

/**
 * A split test's variant pages count down to a fixed date like every live
 * page (pages/countdownDeadline.js; SPEC §9.3, §21). A variant goes live when
 * its test runs on a published funnel. Its countdown's "N hours" becomes a
 * date then: when the test is created or changed on a live funnel, or when
 * the funnel is published with the test running. The control (variant A) is
 * the step's own page, stamped by the funnel's publish. Its "HTML code" sections
 * go live at the same moments, with their code as it is then
 * (customCode/htmlBlocks.stampForPublish).
 */

/** The variants with each page's countdown durations turned into dates; `changed` false when none were. */
function stampVariants(variants, now = new Date()) {
  let changed = false;
  const next = (variants || []).map((variant) => {
    const tree = variant && variant.data && variant.data.builderData;
    if (!tree) return variant;
    const stamped = stampCountdowns(tree, now);
    if (!stamped.changed) return variant;
    changed = true;
    return { ...variant, data: { ...variant.data, builderData: stamped.tree } };
  });
  return { variants: next, changed };
}

const pageOf = (variant) => (variant && variant.data && variant.data.builderData) || null;

/** The variants with every "HTML code" section naming the code it goes live with. */
async function withLiveCode(workspaceId, variants, transaction) {
  const out = [];
  for (const variant of variants) {
    const tree = pageOf(variant);
    out.push(tree ? { ...variant, data: { ...variant.data, builderData: await require('../customCode/htmlBlocks').stampForPublish(workspaceId, tree, { transaction }) } } : variant);
  }
  return out;
}

/** For a test being saved: stamped when its funnel is live, untouched on a draft funnel. */
async function forSave(workspaceId, funnelId, variants, transaction) {
  const funnel = await db.Funnel.findOne({ where: { id: funnelId, workspaceId }, attributes: ['status'], transaction });
  if (funnel && funnel.status === 'published') return withLiveCode(workspaceId, stampVariants(variants).variants, transaction);
  // A copied "HTML code" section gets its own copy of the code, as in the step's own page.
  for (const variant of variants) if (pageOf(variant)) await require('../customCode/htmlBlocks').keepCopies(workspaceId, pageOf(variant), { transaction });
  return variants;
}

/**
 * At the funnel's publish: the running and paused tests on it. Their pages'
 * linked saved sections are filled in too, as the steps' are: a variant page
 * is both what the editor holds and what visitors see, and keeps its links.
 */
async function stampRunning(workspaceId, funnelId, transaction) {
  const { resolveLinkedSections } = require('../savedSections/savedSectionsService');
  const tests = await db.Experiment.findAll({
    where: { workspaceId, funnelId, subjectType: 'funnel_step', status: ['running', 'paused'] },
    transaction,
  });
  for (const test of tests) {
    const linked = [];
    for (const variant of test.variants || []) {
      const tree = variant && variant.data && variant.data.builderData;
      linked.push(tree ? { ...variant, data: { ...variant.data, builderData: await resolveLinkedSections(workspaceId, tree, { transaction, stampCountdowns: true, funnelId }) } } : variant);
    }
    const variants = await withLiveCode(workspaceId, stampVariants(linked).variants, transaction);
    if (JSON.stringify(variants) !== JSON.stringify(test.variants)) await test.update({ variants }, { transaction });
  }
}

module.exports = { stampVariants, forSave, stampRunning };
