'use strict';

const { PERMISSIONS: P } = require('../../core/security/permissions');
const { rowOf } = require('./homeShortcuts');

/**
 * The tables on the Home page: what a member may put there, and what each one
 * needs. The id is what is stored (memberships.home_panels), so it never
 * changes; the words and the drawing live in the dashboard's own catalogue
 * (pages/home/panelCatalog.ts), which holds the same ids.
 *
 * `requires` is what the endpoint behind the table asks for. Most of them are
 * drawn from the one overview the page has read already (analytics/overview),
 * so choosing another costs the store no query.
 */
const HOME_PANEL_CATALOG = Object.freeze(
  [
    { id: 'recent_orders', requires: P.ORDERS_VIEW },
    { id: 'open_orders', requires: P.ORDERS_VIEW },
    { id: 'order_outcomes', requires: P.ORDERS_VIEW },
    { id: 'lost_orders', requires: P.ORDERS_VIEW },
    { id: 'top_products', requires: P.ANALYTICS_VIEW },
    { id: 'sources', requires: P.ANALYTICS_VIEW },
    { id: 'governorates', requires: P.ANALYTICS_VIEW },
    { id: 'conversion', requires: P.ANALYTICS_VIEW },
    { id: 'offers', requires: P.ANALYTICS_VIEW },
    { id: 'funnels', requires: P.ANALYTICS_VIEW },
    { id: 'devices', requires: P.ANALYTICS_VIEW },
  ].map((entry) => Object.freeze(entry))
);

const HOME_PANEL_IDS = Object.freeze(HOME_PANEL_CATALOG.map((entry) => entry.id));
const MAX_HOME_PANELS = 8;

/** The tables of a member who never chose: what came in, what sells, and where buyers are. */
const DEFAULT_HOME_PANELS = Object.freeze(['recent_orders', 'top_products', 'sources', 'governorates']);

/** The ids this member's role may read, in catalogue order. */
function allowedPanels(tenant) {
  return HOME_PANEL_CATALOG.filter((entry) => tenant.hasPermission(entry.requires)).map((entry) => entry.id);
}

/** The body of GET /home-panels, and the bootstrap's part: the same shape as the shortcuts row. */
function homePanelsFor(tenant) {
  return rowOf(tenant.membership.homePanels, DEFAULT_HOME_PANELS, allowedPanels(tenant), MAX_HOME_PANELS);
}

module.exports = { HOME_PANEL_IDS, MAX_HOME_PANELS, DEFAULT_HOME_PANELS, allowedPanels, homePanelsFor };
