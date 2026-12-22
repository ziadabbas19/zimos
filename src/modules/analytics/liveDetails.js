'use strict';

const { countsAsSaleSql } = require('../orders/orderStage');
const { governorateCode } = require('../shipping/governorates');

/**
 * The live view's second half: where today's visits and orders are, how far
 * the visits of the last ten minutes got, who is buying today and what.
 *
 * Read with every snapshot (realtimeStream.js), so each query is held to the
 * store's own day or to minutes, and what was read is kept TTL_MS for every
 * open live view of the store: a busy store moves the stream's fingerprint
 * every few seconds, in each tab, and these six scans need not follow it. A place is a country and, inside Egypt, the
 * governorate the visit is known by (traffic/visitorDetails.js); a visit whose
 * address said neither has no place and is counted in none.
 */

const PLACES = 60;
const TOP_PRODUCTS = 5;
// A timestamp, never a date: a date put AT TIME ZONE goes the other way round
// and started the store's day hours late.
const DAY_START = '(CAST(:today AS timestamp) AT TIME ZONE :tz)';
const YESTERDAY_START = "((CAST(:today AS timestamp) - interval '1 day') AT TIME ZONE :tz)";
const VISIT = 'coalesce(e.session_id, e.visitor_id)';

// Per store, funnel and day: the read in progress or its answer (the way core/utils/storeCountry.js keeps a store's country).
const TTL_MS = 30 * 1000;
const cache = new Map();

function liveDetails(select, replacements, funnelId) {
  const key = `${replacements.workspaceId}|${funnelId || ''}|${replacements.today}`;
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.read;
  const read = readDetails(select, replacements, funnelId);
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  cache.set(key, { read, until: Date.now() + TTL_MS });
  // A read that failed is not kept: the next snapshot asks again.
  read.catch(() => cache.delete(key));
  return read;
}

async function readDetails(select, replacements, funnelId) {
  const eventFunnel = funnelId ? 'AND e.funnel_id = :funnelId' : '';
  const ORDERS_TODAY = `
    SELECT o.id, o.customer_id, o.created_at, o.total_amount, o.ip_country, o.shipping_address_snapshot AS address
      FROM orders o
     WHERE o.workspace_id = :workspaceId AND o.created_at >= ${DAY_START} AND ${countsAsSaleSql('o')}
       AND o.cancelled_at IS NULL AND o.confirmation_state <> 'rejected' ${funnelId ? 'AND o.funnel_id = :funnelId' : ''}`;

  const [visits, yesterday, orders, [steps], [customers], products] = await Promise.all([
    select(
      `SELECT s.country, coalesce(s.governorate, s.governorate_approx) AS governorate, count(DISTINCT ${VISIT}) AS visitors,
              count(DISTINCT ${VISIT}) FILTER (WHERE e.created_at > now() - interval '5 minutes') AS now
         FROM analytics_events e
         JOIN analytics_sessions s ON s.id = e.session_id AND s.workspace_id = e.workspace_id
        WHERE e.workspace_id = :workspaceId AND e.created_at >= ${DAY_START} AND s.country IS NOT NULL ${eventFunnel}
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT ${PLACES}`,
      replacements
    ),
    // Yesterday up to this hour: against the whole day every morning would look bad.
    select(
      `SELECT s.country, coalesce(s.governorate, s.governorate_approx) AS governorate, count(DISTINCT ${VISIT}) AS visitors
         FROM analytics_events e
         JOIN analytics_sessions s ON s.id = e.session_id AND s.workspace_id = e.workspace_id
        WHERE e.workspace_id = :workspaceId AND e.created_at >= ${YESTERDAY_START} AND e.created_at < now() - interval '1 day'
          AND s.country IS NOT NULL ${eventFunnel}
        GROUP BY 1, 2`,
      replacements
    ),
    select(
      `SELECT coalesce(t.address->>'province', t.address->>'governorate') AS province, t.ip_country AS country, count(*) AS orders
         FROM (${ORDERS_TODAY}) t GROUP BY 1, 2 ORDER BY 3 DESC LIMIT ${PLACES}`,
      replacements
    ),
    // Each visit once, at the furthest step it reached.
    select(
      `SELECT count(*) FILTER (WHERE carted AND NOT checking AND NOT bought) AS carts,
              count(*) FILTER (WHERE checking AND NOT bought) AS checkouts,
              count(*) FILTER (WHERE bought) AS purchases
         FROM (SELECT bool_or(e.event_name = 'add_to_cart') AS carted, bool_or(e.event_name = 'begin_checkout') AS checking,
                      bool_or(e.event_name = 'purchase') AS bought
                 FROM analytics_events e
                WHERE e.workspace_id = :workspaceId AND e.created_at > now() - interval '10 minutes'
                  AND e.event_name IN ('add_to_cart', 'begin_checkout', 'purchase') ${eventFunnel}
                GROUP BY ${VISIT}) v`,
      replacements
    ),
    select(
      `SELECT count(*) FILTER (WHERE NOT t.known) AS new, count(*) FILTER (WHERE t.known) AS returning
         FROM (SELECT d.customer_id, bool_or(EXISTS (
                        SELECT 1 FROM orders p
                         WHERE p.workspace_id = :workspaceId AND p.customer_id = d.customer_id AND p.created_at < ${DAY_START}
                           AND ${countsAsSaleSql('p')} AND p.cancelled_at IS NULL)) AS known
                 FROM (${ORDERS_TODAY}) d WHERE d.customer_id IS NOT NULL GROUP BY 1) t`,
      replacements
    ),
    select(
      `SELECT i.product_id AS id, max(p.name) AS name, sum(i.quantity) AS units, sum(i.line_total_amount) AS sales
         FROM (${ORDERS_TODAY}) t
         JOIN order_items i ON i.order_id = t.id
         JOIN products p ON p.id = i.product_id
        GROUP BY 1 ORDER BY 4 DESC LIMIT ${TOP_PRODUCTS}`,
      replacements
    ),
  ]);

  const places = new Map();
  const add = (country, governorate, counts) => {
    if (!country) return;
    const key = `${country}:${governorate || ''}`;
    const place = places.get(key) || { country, governorate: governorate || null, visitors: 0, now: 0, orders: 0, before: 0 };
    for (const [name, value] of Object.entries(counts)) place[name] += Number(value);
    places.set(key, place);
  };
  for (const v of visits) add(v.country, v.governorate, { visitors: v.visitors, now: v.now });
  // An order is where it is going: a governorate says Egypt whatever the buyer's connection said.
  for (const o of orders) {
    const governorate = governorateCode(o.province);
    add(governorate ? 'EG' : o.country, governorate, { orders: o.orders });
  }

  // Only beside a place that has something today: one that went quiet is not on today's map.
  for (const v of yesterday) {
    const place = places.get(`${v.country}:${v.governorate || ''}`);
    if (place) place.before = Number(v.visitors);
  }

  return {
    places: [...places.values()].sort((a, b) => b.visitors - a.visitors || b.orders - a.orders),
    steps: { carts: Number(steps.carts), checkouts: Number(steps.checkouts), purchases: Number(steps.purchases) },
    customers: { new: Number(customers.new), returning: Number(customers.returning) },
    products: products.map((p) => ({ id: p.id, name: p.name, units: Number(p.units), sales: Number(p.sales) })),
  };
}

module.exports = { liveDetails, DAY_START, TTL_MS, forget: () => cache.clear() };
