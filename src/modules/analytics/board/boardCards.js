'use strict';

const { rowOf } = require('../../dashboard/homeShortcuts');

/**
 * The cards of the Analytics page: what a member may put on their board. The
 * id is what is stored (memberships.analytics_board), so it never changes; the
 * words and the drawing live in the dashboard's own catalogue
 * (pages/analytics/board/cardCatalog.ts), which a test there keeps in step
 * with this list.
 *
 * `kpi_*` ids are the numbers of the strip on top, the others the cards below
 * it; one ordered list holds both.
 *
 * No database in this file.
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

/** The body of GET /board-layout: a member who never arranged the board gets the default one. */
function layoutFor(membership) {
  const { shortcuts, ...rest } = rowOf(membership.analyticsBoard, DEFAULT_BOARD, BOARD_CARD_IDS, BOARD_CARD_IDS.length);
  return { cards: shortcuts, customized: rest.customized, defaults: rest.defaults, available: rest.available };
}

module.exports = { BOARD_CARD_IDS, DEFAULT_BOARD, layoutFor };
