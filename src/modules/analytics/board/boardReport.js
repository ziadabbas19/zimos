'use strict';

const { rate, toNumber } = require('../analyticsService');
const { context, previousWindow, windowSql, customerCohorts, autoUnit } = require('../reportsService');
const { STOCK_SQL } = require('../orderProductReports');
const { VISIT_DIMENSIONS, visitRows, orderRows, pair } = require('./dimensions');
const { storeFeatureOn } = require('../../../core/middleware/storeFeatures');
const { disputeFigures } = require('../../paymentDisputes/disputeFigures');
const { posFigures } = require('../../pos/posFigures');

/**
 * The Analytics board's cards that the sales report does not already answer
 * (the page reads GET /reports/sales beside this): who bought what and from
 * where, against the comparison period, the customer cohorts and how much of
 * the stock sold. One request, aggregated in Postgres.
 *
 * Definitions are reportsService's; the money is in minor units.
 */

const TOP = 6;
const COHORT_MONTHS = 12;
const BOARD_VISITS = ['device', 'location', 'landing', 'referrer', 'social'];
const BOARD_ORDERS = ['channel', 'product', 'governorate'];

const keysOf = (rows) => rows.map((row) => row.key);

/** Months from `cohort` ("2026-09") to now, in the store's time. */
function monthsSince(cohort, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const part = (type) => Number(parts.find((p) => p.type === type).value);
  const [year, month] = cohort.split('-').map(Number);
  return (part('year') - year) * 12 + part('month') - month;
}

/**
 * The share of each month's new customers that ordered again 1, 2, … months
 * later. A month that has come and brought nobody back is 0; one still ahead
 * is left out. `all` weighs every cohort old enough to have reached the month.
 */
async function cohortTable(run, tz) {
  const cohorts = (await customerCohorts(run, COHORT_MONTHS)).map((row) => {
    const back = Array.from({ length: monthsSince(row.cohort, tz) }, (_, i) => row.months[i + 1] || 0);
    return { cohort: row.cohort, size: row.size, back };
  });
  const longest = Math.max(0, ...cohorts.map((c) => c.back.length));
  return {
    cohorts: cohorts.map((c) => ({ cohort: c.cohort, size: c.size, retention: c.back.map((n) => rate(n, c.size)) })),
    all: {
      size: cohorts.reduce((sum, c) => sum + c.size, 0),
      retention: Array.from({ length: longest }, (_, i) => {
        const reached = cohorts.filter((c) => c.back.length > i);
        return rate(
          reached.reduce((sum, c) => sum + c.back[i], 0),
          reached.reduce((sum, c) => sum + c.size, 0)
        );
      }),
    },
  };
}

/**
 * Sell-through: units sold ÷ (units sold + units still on the shelf). Only
 * products whose stock is counted; one that may be oversold has no shelf to
 * be a share of.
 */
async function sellThrough({ run, ORDERS }) {
  const rows = await run(
    `
    WITH ord AS (${ORDERS}),
         sold AS (
           SELECT i.product_id, max(i.product_name_snapshot) AS name, sum(i.quantity) AS units
             FROM ord JOIN order_items i ON i.order_id = ord.id
            WHERE ord.live AND i.product_id IS NOT NULL
            GROUP BY 1),
         stock AS (${STOCK_SQL})
    SELECT sold.product_id, coalesce(p.name, sold.name) AS name, sold.units, stock.available
      FROM sold
      JOIN stock ON stock.product_id = sold.product_id AND NOT stock.oversells
      JOIN products p ON p.id = sold.product_id AND p.workspace_id = :workspaceId
     ORDER BY sold.units::numeric / nullif(sold.units + stock.available, 0) DESC NULLS LAST, sold.units DESC, name
     LIMIT :limit`,
    { limit: TOP }
  );
  return rows.map((r) => {
    const [units, available] = [toNumber(r.units), toNumber(r.available)];
    return { productId: r.product_id, name: r.name, units, available, rate: rate(units, units + available) };
  });
}

function windows(ctx, workspaceId, query) {
  const compare = query.compare || 'previous';
  const before = previousWindow(ctx.window, compare, query);
  return {
    compare,
    before,
    now: windowSql(workspaceId, ctx.window, ctx.tz),
    prev: before ? windowSql(workspaceId, before, ctx.tz) : null,
  };
}

const describe = (ctx, { compare, before }) => ({
  range: { from: ctx.window.start, to: ctx.window.end, timeZone: ctx.tz },
  previousRange: before ? { from: before.start, to: before.end } : null,
  compare,
  currency: ctx.currency,
});

/** `money`: whether the reader may see what was paid and disputed (financial_reports.view), as the disputes reports ask (listReports.js). */
async function getBoardReport(workspaceId, query = {}, { money = true } = {}) {
  const ctx = await context(workspaceId, query);
  const w = windows(ctx, workspaceId, query);

  const [visits, cohorts, sold, ...orders] = await Promise.all([
    visitRows(w.now, BOARD_VISITS, { limit: TOP }),
    cohortTable(w.now.run, ctx.tz),
    sellThrough(w.now),
    ...BOARD_ORDERS.map((dim) => orderRows(w.now, dim, { limit: TOP })),
  ]);
  // Then the same rows in the comparison period: only those the cards show.
  const [visitsBefore, ...ordersBefore] = w.prev
    ? await Promise.all([
        visitRows(w.prev, BOARD_VISITS, { keys: Object.fromEntries(BOARD_VISITS.map((dim) => [dim, keysOf(visits[dim])])) }),
        ...BOARD_ORDERS.map((dim, i) => orderRows(w.prev, dim, { keys: keysOf(orders[i]) })),
      ])
    : [null];

  return {
    ...describe(ctx, w),
    refreshedAt: new Date(),
    visits: Object.fromEntries(BOARD_VISITS.map((dim) => [dim, pair(visits[dim], visitsBefore && visitsBefore[dim])])),
    orders: Object.fromEntries(BOARD_ORDERS.map((dim, i) => [dim, pair(orders[i], w.prev && ordersBefore[i])])),
    cohorts,
    sellThrough: sold,
    // The disputes card, only while STORE_FEATURES names payment_disputes.
    disputes: money && storeFeatureOn('payment_disputes') ? await disputeFigures(w.now, w.prev) : null,
    // The till card, only while STORE_FEATURES names pos.
    pos: storeFeatureOn('pos') ? await posFigures(w.now, w.prev) : null,
  };
}

/** One dimension in full, for the explorer: every number of its rows, against the comparison period. */
async function getExploreReport(workspaceId, query) {
  const ctx = await context(workspaceId, query);
  const w = windows(ctx, workspaceId, query);
  const dim = query.by;
  const limit = Number(query.limit) || 50;
  const isVisits = VISIT_DIMENSIONS.includes(dim);
  const read = async (sql, options) => (isVisits ? (await visitRows(sql, [dim], options))[dim] : orderRows(sql, dim, options));

  const rows = await read(w.now, { limit });
  const before = w.prev && rows.length > 0 ? await read(w.prev, { keys: isVisits ? { [dim]: keysOf(rows) } : keysOf(rows) }) : w.prev && [];
  return { ...describe(ctx, w), unit: autoUnit(ctx.window), by: dim, rows: pair(rows, before) };
}

module.exports = { getBoardReport, getExploreReport };
