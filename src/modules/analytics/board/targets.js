'use strict';

const db = require('../../../db/models');
const { changeWorkspace } = require('../../workspaces/workspaceSettings');
const { context, windowSql, salesSeries } = require('../reportsService');

/**
 * The store's monthly targets: a number to reach by the end of the month, for
 * the figures that add up over it. Everyone who reads the analytics sees them
 * with where the month stands; the store's managers set them.
 */
const TARGET_METRICS = Object.freeze(['totalSales', 'deliveredSales', 'orders', 'sessions']);
const FIELD = { totalSales: 'sales', deliveredSales: 'deliveredSales', orders: 'orders', sessions: 'sessions' };

/** "2026-12" and the day of it, in the store's time. */
function storeMonth(tz, now = new Date()) {
  const [year, month, day] = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now)
    .split('-')
    .map(Number);
  return { month: `${year}-${String(month).padStart(2, '0')}`, day, days: new Date(Date.UTC(year, month, 0)).getUTCDate() };
}

async function getTargets(workspaceId) {
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['analyticsTargets'] });
  const targets = (workspace && workspace.analyticsTargets) || {};
  const ctx = await context(workspaceId, {});
  const { month, day, days } = storeMonth(ctx.tz);
  const set = TARGET_METRICS.filter((metric) => targets[metric] > 0);
  let current = null;
  if (set.length > 0) {
    // 32 days back always reaches the month's first moment, whatever the zone;
    // the series is by the store's months, so its last bucket is this one.
    const end = new Date();
    const rows = await salesSeries(windowSql(workspaceId, { start: new Date(end.getTime() - 32 * 86400000), end }, ctx.tz), 'month');
    current = rows.find((row) => row.bucket.startsWith(month)) || null;
  }
  return {
    month,
    day,
    days,
    currency: ctx.currency,
    metrics: TARGET_METRICS,
    targets: set.map((metric) => ({ metric, target: targets[metric], current: current ? current[FIELD[metric]] : 0 })),
  };
}

/** A metric left out keeps its target; null or 0 takes it away. */
async function saveTargets(workspaceId, change) {
  let before;
  let after;
  await changeWorkspace(workspaceId, (workspace) => {
    before = workspace.analyticsTargets || {};
    after = { ...before };
    for (const [metric, value] of Object.entries(change)) {
      if (value) after[metric] = value;
      else delete after[metric];
    }
    return { analyticsTargets: Object.keys(after).length > 0 ? after : null };
  });
  return { before, after };
}

module.exports = { TARGET_METRICS, getTargets, saveTargets };
