'use strict';

const { DIMENSIONS } = require('./dimensions');
const { LIST_REPORTS } = require('./listReports');

/**
 * The cards of the Analytics page: what a member may put on their board. The
 * id is what is stored (memberships.analytics_board), so it never changes; the
 * words and the drawing live in the dashboard's own catalogue
 * (pages/analytics/board/cardCatalog.ts), which a test there keeps in step
 * with this list.
 *
 * `kpi_*` ids are the numbers of the strip on top, the others the cards below
 * it; one ordered list holds both. The same list holds two more kinds of id:
 *
 *   report:<number>:<split>   a report of the explorer kept as a card
 *   list:<name>               a report that is a list of its own (listReports.js)
 *   section:<id>              a heading: the cards after it are its own, up to the next
 *
 * No query in this file.
 */
const BOARD_CARD_IDS = Object.freeze([
  'kpi_gross_sales',
  'kpi_returning_rate',
  'kpi_orders_fulfilled',
  'kpi_orders',
  'kpi_delivered_sales',
  'kpi_confirmation_rate',
  'kpi_delivery_rate',
  'kpi_return_rate',
  'kpi_total_sales',
  'kpi_net_sales',
  'kpi_average_order_value',
  'kpi_sessions',
  'kpi_conversion_rate',
  'kpi_units_sold',
  'kpi_new_customers',
  'kpi_abandoned_checkouts',

  'sales_over_time',
  'sales_breakdown',
  'sales_by_channel',
  'average_order_value_over_time',
  'sales_by_product',
  'sessions_over_time',
  'conversion_over_time',
  'conversion_breakdown',
  'sessions_by_device',
  'sessions_by_location',
  'sales_by_social',
  'customer_cohorts',
  'sessions_by_landing',
  'sessions_by_social',
  'sales_by_referrer',
  'sessions_by_referrer',
  'marketing_channels',
  'sales_by_governorate',
  'sell_through',
  'sales_by_payment',
  'new_and_returning',
  'orders_heatmap',
  'lost_orders',
  // Chargebacks (modules/paymentDisputes): the dashboard draws it only while payment_disputes is on.
  'payment_disputes',
  // Till sales (modules/pos): the dashboard draws it only while pos is on.
  'pos_sales',
]);

/** Kept off the default board: the first row stays the four numbers a store reads first, then the four of cash on delivery. */
const NOT_DEFAULT = new Set([
  'kpi_total_sales',
  'kpi_net_sales',
  'kpi_average_order_value',
  'kpi_sessions',
  'kpi_conversion_rate',
  'kpi_units_sold',
  'kpi_new_customers',
  'kpi_abandoned_checkouts',
]);
const DEFAULT_BOARD = Object.freeze(BOARD_CARD_IDS.filter((id) => !NOT_DEFAULT.has(id)));

const MAX_BOARD = 100;
const MAX_SECTIONS = 12;
/** One, two or all three of the board's columns. A card not named here keeps its own width. */
const CARD_SIZES = Object.freeze(['small', 'wide', 'full']);
const SECTION = /^section:[a-z0-9]{1,12}$/;
// The numbers a split knows are the dashboard's (boardMetrics.ts): a pair it cannot draw is simply not shown.
const REPORT = new RegExp(`^report:[a-zA-Z]{1,30}:(time|${DIMENSIONS.join('|')})$`);
const FIXED = new Set([...BOARD_CARD_IDS, ...LIST_REPORTS.map((name) => `list:${name}`)]);

const isSection = (id) => SECTION.test(id);
const isBoardEntry = (id) => FIXED.has(id) || REPORT.test(id) || isSection(id);

/** What is kept of a look beside this list of cards: nothing about a card or a section that is not on it. */
function lookOf(cards, { sizes = {}, sections = {} }) {
  const on = new Set(cards);
  const kept = (map) => Object.fromEntries(Object.entries(map).filter(([id]) => on.has(id)));
  return { sizes: kept(sizes), sections: kept(sections) };
}

/** The body of GET /board-layout: a member who never arranged the board gets the default one. */
function layoutFor(membership) {
  const { analyticsBoard: stored, analyticsBoardLook } = membership;
  const look = analyticsBoardLook || {};
  const customized = Array.isArray(stored);
  const cards = [...new Set(customized ? stored : DEFAULT_BOARD)].filter(isBoardEntry);
  return {
    customized,
    cards,
    defaults: [...DEFAULT_BOARD],
    available: [...BOARD_CARD_IDS],
    max: MAX_BOARD,
    ...lookOf(cards, look),
    money: look.money || null,
    insights: look.insights !== false,
  };
}

module.exports = { BOARD_CARD_IDS, DEFAULT_BOARD, CARD_SIZES, MAX_BOARD, MAX_SECTIONS, isSection, isBoardEntry, lookOf, layoutFor };
