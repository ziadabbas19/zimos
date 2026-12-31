'use strict';

const { rate, toNumber, salesDownToNetSql } = require('../analyticsService');

/**
 * One table for every "… by …" card and for the explorer: a dimension's rows
 * with all their numbers. Two families, since a visit and an order do not know
 * the same things:
 *
 *   visits   where they came from, landed, on what device; `orders` and
 *            `sales` are those of the visit's own purchases, so an order taken
 *            by phone is on no visit
 *   orders   every order of the range, whoever placed it
 *
 * Sorting picks the rows; every number of a row is always there.
 */

// A visit's social network, from its utm source or its referrer: "ig",
// "l.instagram.com" and "instagram_ads" are all Instagram. Constant patterns,
// never input. \\m and \\M are Postgres word edges; "_" is part of a word
// there, so it is turned into a space first.
const SOCIAL = [
  ['instagram', 'instagram|ig'],
  ['facebook', 'facebook|fb|meta'],
  ['tiktok', 'tiktok'],
  ['snapchat', 'snapchat|snap'],
  ['whatsapp', 'whatsapp|wa\\.me'],
  ['telegram', 'telegram|t\\.me'],
  ['x', 'twitter|t\\.co|x\\.com'],
  ['threads', 'threads'],
  ['youtube', 'youtube|youtu\\.be'],
  ['pinterest', 'pinterest'],
  ['linkedin', 'linkedin|lnkd\\.in'],
  ['reddit', 'reddit'],
];
const socialSql = (column) =>
  `CASE ${SOCIAL.map(([name, pattern]) => `WHEN replace(${column}, '_', ' ') ~* '\\m(${pattern})\\M' THEN '${name}'`).join(' ')} END`;

// One row per visit, with what each visit dimension reads.
const VISITS = `
    SELECT DISTINCT ON (ev.sid) ev.sid,
           coalesce(nullif(s.device, ''), nullif(ev.metadata->>'device', ''), 'unknown') AS device,
           coalesce(s.governorate, s.governorate_approx, s.country) AS location,
           split_part(coalesce(nullif(ev.landing_page, ''), nullif(ev.url_path, ''), '/'), '?', 1) AS landing,
           coalesce(nullif(ev.referrer_domain, ''), 'direct') AS referrer,
           coalesce(nullif(ev.source, ''), nullif(ev.referrer_domain, ''), 'direct') AS source,
           coalesce(${socialSql("coalesce(ev.source, '')")}, ${socialSql("coalesce(ev.referrer_domain, '')")}) AS social
      FROM ev
      LEFT JOIN analytics_sessions s ON s.id = ev.session_id AND s.workspace_id = :workspaceId
     ORDER BY ev.sid, ev.created_at, ev.id`;

const VISIT_DIMENSIONS = ['device', 'location', 'landing', 'referrer', 'source', 'social'];

const ORDER_DIMENSIONS = {
  channel: 'channel',
  governorate: 'governorate',
  payment: 'payment_method',
  carrier: 'carrier',
  stage: 'stage',
};

const DIMENSIONS = [...VISIT_DIMENSIONS, ...Object.keys(ORDER_DIMENSIONS), 'product'];

/** Only these rows (the comparison period of rows already picked), or all of them. */
const picked = (keys) => (keys ? { only: true, keys: JSON.stringify(keys) } : { only: false, keys: '{}' });
const KEEP = '(NOT :only OR jsonb_exists(CAST(:keys AS jsonb)->d.dim, d.key))';

/**
 * The top `limit` rows of each visit dimension asked for, by visits and by
 * sales both, from one pass over the range's events: `{ device: [...], … }`.
 * `keys` ({ dimension: [key] }) reads exactly those rows instead.
 */
async function visitRows(sql, dims, { limit = 8, keys = null } = {}) {
  const { run, EVENTS, ORDERS, BOUGHT } = sql;
  const values = dims.filter((d) => VISIT_DIMENSIONS.includes(d)).map((d) => `('${d}', v.${d})`);
  const rows = await run(
    `
    WITH ev AS (${EVENTS}), ord AS (${ORDERS}), visits AS (${VISITS}), bought AS (${BOUGHT}),
         paid AS (SELECT sid, count(DISTINCT order_id) AS orders, coalesce(sum(total), 0) AS sales FROM bought GROUP BY 1),
         sums AS (
           SELECT d.dim, d.key, count(*) AS sessions,
                  coalesce(sum(p.orders), 0) AS orders, coalesce(sum(p.sales), 0) AS sales
             FROM visits v
             LEFT JOIN paid p ON p.sid = v.sid
            CROSS JOIN LATERAL (VALUES ${values.join(', ')}) AS d(dim, key)
            WHERE d.key IS NOT NULL AND ${KEEP}
            GROUP BY 1, 2),
         ranked AS (
           SELECT sums.*,
                  row_number() OVER (PARTITION BY dim ORDER BY sessions DESC, sales DESC, key) AS by_sessions,
                  row_number() OVER (PARTITION BY dim ORDER BY sales DESC, sessions DESC, key) AS by_sales
             FROM sums)
    SELECT * FROM ranked
     WHERE :only OR by_sessions <= :limit OR (by_sales <= :limit AND sales > 0)
     ORDER BY dim, by_sessions`,
    { limit, ...picked(keys) }
  );
  const out = Object.fromEntries(dims.map((d) => [d, []]));
  for (const r of rows) {
    const [sessions, orders, sales] = [toNumber(r.sessions), toNumber(r.orders), toNumber(r.sales)];
    out[r.dim].push({
      key: r.key,
      sessions,
      orders,
      sales,
      conversionRate: rate(orders, sessions),
      averageOrderValue: orders > 0 ? Math.round(sales / orders) : 0,
    });
  }
  return out;
}

const ORDER_NUMBERS = `
           count(*) AS orders,
           ${salesDownToNetSql('total', 'refunded')},
           coalesce(sum(subtotal), 0) AS gross,
           coalesce(sum(discount), 0) AS discounts,
           coalesce(sum(units) FILTER (WHERE live), 0) AS units,
           coalesce(sum(total) FILTER (WHERE stage = 'delivered'), 0) AS delivered_sales,
           count(*) FILTER (WHERE stage = 'delivered') AS delivered,
           count(*) FILTER (WHERE stage IN ('returned', 'delivery_failed')) AS returned`;

const orderRow = (r) => {
  const [orders, sales] = [r.orders, r.sales].map(toNumber);
  // Parcels that ended: one still on its way is neither delivered nor returned.
  const ended = toNumber(r.delivered) + toNumber(r.returned);
  return {
    key: r.key,
    name: r.name || undefined,
    orders,
    sales,
    netSales: toNumber(r.net_sales),
    grossSales: toNumber(r.gross),
    discounts: toNumber(r.discounts),
    units: toNumber(r.units),
    deliveredSales: toNumber(r.delivered_sales),
    averageOrderValue: orders > 0 ? Math.round(sales / orders) : 0,
    deliveryRate: rate(toNumber(r.delivered), ended),
    returnRate: rate(toNumber(r.returned), ended),
  };
};

/**
 * The top `limit` rows of one order dimension by sales, or exactly the rows in
 * `keys`. The governorate is optional at checkout: the orders without one are
 * a row of their own, key null, so that the split adds up to the orders.
 */
async function orderRows(sql, dim, { limit = 8, keys = null } = {}) {
  const { run, ORDERS } = sql;
  const units = 'LEFT JOIN LATERAL (SELECT sum(i.quantity) AS units FROM order_items i WHERE i.order_id = ord.id) q ON TRUE';
  // A product's row counts its own lines: what it sold for, not the whole
  // order it was in; the order's own discount and refund are on no product.
  const lines =
    dim === 'product'
      ? `SELECT i.product_id::text AS key, max(i.product_name_snapshot) AS name, ord.live, ord.stage,
                sum(i.line_total_amount) AS total, sum(i.unit_price_amount * i.quantity) AS subtotal,
                sum(i.line_discount_amount) AS discount, 0 AS refunded, sum(i.quantity) AS units
           FROM ord JOIN order_items i ON i.order_id = ord.id
          WHERE i.product_id IS NOT NULL
          GROUP BY i.product_id, ord.id, ord.live, ord.stage`
      : `SELECT ord.${ORDER_DIMENSIONS[dim]}::text AS key, NULL::text AS name, ord.live, ord.stage, ord.total, ord.subtotal, ord.discount, ord.refunded, q.units
           FROM ord ${units}`;
  const kept = dim === 'governorate' ? `(${KEEP} OR (d.key IS NULL AND CAST(:keys AS jsonb)->d.dim @> '[null]'))` : `d.key IS NOT NULL AND ${KEEP}`;
  const rows = await run(
    `
    WITH ord AS (${ORDERS}), lines AS (${lines})
    SELECT d.key, max(d.name) AS name, ${ORDER_NUMBERS}
      FROM (SELECT lines.*, '${dim}'::text AS dim FROM lines) d
     WHERE ${kept}
     GROUP BY d.key
     ORDER BY sales DESC, orders DESC, d.key
     LIMIT :limit`,
    { limit: keys ? 1000 : limit, ...picked(keys && { [dim]: keys }) }
  );
  return rows.map(orderRow);
}

/** Each row with the comparison period's numbers beside it (`previous`: null without one). */
function pair(rows, before) {
  if (!before) return rows.map((row) => ({ ...row, previous: null }));
  const byKey = new Map(before.map((row) => [row.key, row]));
  return rows.map((row) => {
    const found = byKey.get(row.key);
    const previous = {};
    for (const [name, value] of Object.entries(row)) {
      if (name === 'key' || name === 'name' || value === undefined) continue;
      // Nothing then: a count was zero, a rate had nothing to be a share of.
      previous[name] = found ? found[name] : /Rate$/.test(name) ? null : 0;
    }
    return { ...row, previous };
  });
}

module.exports = { DIMENSIONS, VISIT_DIMENSIONS, visitRows, orderRows, pair };
