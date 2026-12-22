'use strict';

const db = require('../../db/models');
const logger = require('../../core/utils/logger');
const { storeFeatureOn } = require('../../core/middleware/storeFeatures');

/**
 * Two things the storefront's tracker sends that are not something a visitor
 * did: how fast a page loaded (`page_speed`) and what a search of the shop
 * found (`search_results`). They travel in the events batch and are taken out
 * of it here, so they never make a visit, end a bounce or reach an ad pixel.
 *
 * A figure out of any page's reach is dropped, not clipped: it is a broken
 * clock, and one such reading must not move a store's numbers.
 */

const SPEED = 'page_speed';
const SEARCH = 'search_results';
const PER_BATCH = 5;
const MAX_MS = 60 * 1000;
const MAX_SHIFT = 10;

const isMeasure = (event) => event.name === SPEED || event.name === SEARCH;
const within = (value, max) => (typeof value === 'number' && value >= 0 && value <= max ? value : null);
const whole = (value) => (value === null ? null : Math.round(value));

/** One INSERT for all of a table's rows: a batch is one round trip, not one a measure. */
async function insert(table, columns, rows) {
  if (rows.length === 0) return;
  const replacements = {};
  const values = rows.map((row, i) => {
    columns.forEach((c) => {
      replacements[`${c}${i}`] = row[c];
    });
    return `(${columns.map((c) => `:${c}${i}`).join(', ')})`;
  });
  await db.sequelize.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${values.join(', ')}`, { replacements });
}

const SPEED_COLUMNS = ['workspace_id', 'session_id', 'created_at', 'path', 'device', 'lcp_ms', 'inp_ms', 'cls'];
const SEARCH_COLUMNS = ['workspace_id', 'session_id', 'created_at', 'query', 'results'];

/**
 * Stores a batch's measures. Returns how many were kept; a failure is logged, never answered.
 * Only the board reads them (board/listReports.js): while STORE_FEATURES does not name
 * analytics_board nothing is written, as the visit details wait for TRAFFIC_DETAILS_ENABLED.
 */
async function store(workspaceId, sessionId, measures, { device, at }) {
  if (!storeFeatureOn('analytics_board')) return 0;
  const speeds = [];
  const searches = [];
  for (const event of measures.slice(0, PER_BATCH)) {
    const data = event.data || {};
    const row = { workspace_id: workspaceId, session_id: sessionId, created_at: at(event.occurredAt) };
    if (event.name === SPEED) {
      const lcp = whole(within(data.lcp, MAX_MS));
      const inp = whole(within(data.inp, MAX_MS));
      const cls = within(data.cls, MAX_SHIFT);
      if (lcp === null && inp === null && cls === null) continue;
      const path = String(event.path || '/').split(/[?#]/)[0].slice(0, 500) || '/';
      speeds.push({ ...row, path, device: device || null, lcp_ms: lcp, inp_ms: inp, cls });
    } else {
      const query = typeof data.query === 'string' ? data.query.trim().toLowerCase().slice(0, 100) : '';
      if (!query || !Number.isInteger(data.results) || data.results < 0 || data.results > 1e6) continue;
      searches.push({ ...row, query, results: data.results });
    }
  }
  try {
    await Promise.all([insert('page_speed_samples', SPEED_COLUMNS, speeds), insert('store_searches', SEARCH_COLUMNS, searches)]);
    return speeds.length + searches.length;
  } catch (err) {
    logger.warn(`[analytics] measures not stored: ${err.message}`);
    return 0;
  }
}

module.exports = { isMeasure, store };
