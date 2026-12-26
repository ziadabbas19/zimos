'use strict';

const crypto = require('crypto');
const Joi = require('joi');
const { QueryTypes } = require('sequelize');
const db = require('../../db/models');
const { STAGE_SQL, LATEST_SHIPMENT_JOIN, countsAsSaleSql } = require('../orders/orderStage');

/**
 * How likely an open order is to be delivered: GET
 * /workspaces/:ws/orders/delivery-odds?ids=… (STORE_FEATURES delivery_odds),
 * one request for the page of orders the merchant is looking at. That name only
 * shows the chance. STORE_FEATURES delivery_odds_rules is what lets it judge a
 * new order (networkFor: the risk score and min_network_delivery_rate), on
 * every store at once, so a platform can show the chance and refuse nobody.
 *
 * The record of the order's phone, everywhere it is known:
 *   - every store on Zimos, as counts only (delivered, returned, cancelled),
 *     never which store or which order. This is the platform-wide delivery
 *     rate fraud/capabilities.js was waiting for;
 *   - closed orders from before the store came to Zimos (customer_history,
 *     migration 769), matched on a fingerprint of the phone.
 * The order itself is never counted in its own odds.
 *
 * A record of one delivered order is not 100%: the store's delivery rate in
 * the order's governorate is mixed in as if it were WEIGHT orders,
 *
 *     p = (delivered + WEIGHT × area) / (delivered + returned + ½ cancelled + WEIGHT)
 *
 * A cancellation weighs half a refusal: it is often a duplicate, or the
 * merchant's own. A phone with no closed order gets the area's rate. The area
 * rate is the store's closed orders there over AREA_DAYS, once it has AREA_MIN
 * of them; otherwise the store's rate overall, and FALLBACK for a new store.
 *
 * The same weights as the Sharks panel's DeliveryOdds, so a phone reads the
 * same percentage in both.
 */

const WEIGHT = 3;
const CANCEL_WEIGHT = 0.5;
const AREA_MIN = 30;
const AREA_DAYS = 180;
const AREA_TTL_MS = 6 * 60 * 60 * 1000;
const FALLBACK = 0.6;
const HIGH = 70;
const MID = 45;
const MAX_IDS = 100;

// Part of every fingerprint in customer_history. The Sharks tool that turns a
// shop's export into rows uses the same one, so its files load as they are;
// changing it cuts the stored history off from every phone.
const PEPPER = 'sharks-customer-history-v1|';

const HISTORY_OUTCOME = Object.freeze({ 1: 'ok', 2: 'returned', 3: 'cancelled' });

/** The phone's last 10 digits: 010…, +2010… and 2010… are one customer. */
function phoneKey(phoneNormalized) {
  const digits = String(phoneNormalized || '').replace(/\D/g, '');
  if (digits.length < 9) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** customer_history.phone_hash of a 10-digit key. */
function historyHash(key) {
  return crypto.createHash('sha256').update(`${PEPPER}0${key}`).digest('hex').slice(0, 32);
}

const zero = () => ({ ok: 0, returned: 0, cancelled: 0 });

/** The odds from the counts. Apart from the queries, for the tests. */
function score(counts, areaRate) {
  const closed = counts.ok + counts.returned + counts.cancelled;
  const seen = counts.ok + counts.returned + CANCEL_WEIGHT * counts.cancelled;
  const pct = Math.round(((counts.ok + WEIGHT * areaRate) / (seen + WEIGHT)) * 100);
  return {
    ...counts,
    closed,
    pct,
    level: pct >= HIGH ? 'high' : pct >= MID ? 'mid' : 'low',
    isNew: closed === 0,
    areaPct: Math.round(areaRate * 100),
  };
}

/** A closed order does not count in its own odds. */
function withoutSelf(counts, stage) {
  const out = { ...counts };
  if (stage === 'delivered') out.ok = Math.max(0, out.ok - 1);
  else if (stage === 'returned') out.returned = Math.max(0, out.returned - 1);
  else if (stage === 'cancelled') out.cancelled = Math.max(0, out.cancelled - 1);
  return out;
}

const GOVERNORATE_SQL = "COALESCE(NULLIF(o.shipping_address_snapshot->>'governorate', ''), o.shipping_address_snapshot->>'province')";

// A store's area rates move slowly and are read on every page of orders.
const areaCache = new Map();

async function areaRates(workspaceId, transaction = null) {
  const hit = areaCache.get(workspaceId);
  if (hit && hit.at > Date.now() - AREA_TTL_MS) return hit.rates;
  const rows = await db.sequelize.query(
    `SELECT x.gov, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE x.stage = 'delivered')::int AS ok
       FROM (SELECT ${GOVERNORATE_SQL} AS gov, ${STAGE_SQL} AS stage
               FROM orders o${LATEST_SHIPMENT_JOIN}
              WHERE o.workspace_id = $workspaceId
                AND o.created_at >= NOW() - INTERVAL '${AREA_DAYS} days'
                AND ${countsAsSaleSql('o')}) x
      WHERE x.stage IN ('delivered', 'returned', 'cancelled')
      GROUP BY x.gov`,
    { bind: { workspaceId }, type: QueryTypes.SELECT, transaction }
  );
  let n = 0;
  let ok = 0;
  const by = {};
  for (const r of rows) {
    n += r.n;
    ok += r.ok;
    if (r.gov && r.n >= AREA_MIN) by[r.gov] = r.ok / r.n;
  }
  const rates = { all: n >= AREA_MIN ? ok / n : FALLBACK, by };
  areaCache.set(workspaceId, { at: Date.now(), rates });
  return rates;
}

/** [phone_normalized => counts] over every store's closed orders. */
async function platformCounts(phones, transaction = null) {
  if (!phones.length) return {};
  const rows = await db.sequelize.query(
    `SELECT x.phone,
            COUNT(*) FILTER (WHERE x.stage = 'delivered')::int AS ok,
            COUNT(*) FILTER (WHERE x.stage = 'returned')::int AS returned,
            COUNT(*) FILTER (WHERE x.stage = 'cancelled')::int AS cancelled
       FROM (SELECT c.phone_normalized AS phone, ${STAGE_SQL} AS stage
               FROM customers c
               JOIN orders o ON o.workspace_id = c.workspace_id AND o.customer_id = c.id${LATEST_SHIPMENT_JOIN}
              WHERE c.phone_normalized = ANY($phones)
                AND ${countsAsSaleSql('o')}) x
      WHERE x.stage IN ('delivered', 'returned', 'cancelled')
      GROUP BY x.phone`,
    { bind: { phones }, type: QueryTypes.SELECT, transaction }
  );
  return Object.fromEntries(rows.map((r) => [r.phone, { ok: r.ok, returned: r.returned, cancelled: r.cancelled }]));
}

/** [key => counts] from the orders kept from before Zimos. */
async function historyCounts(keys, transaction = null) {
  const byHash = new Map(keys.filter((k) => k.length === 10).map((k) => [historyHash(k), k]));
  if (!byHash.size) return {};
  const rows = await db.sequelize.query(
    `SELECT phone_hash, outcome, COUNT(*)::int AS n
       FROM customer_history
      WHERE phone_hash = ANY($hashes) AND outcome > 0
      GROUP BY phone_hash, outcome`,
    { bind: { hashes: [...byHash.keys()] }, type: QueryTypes.SELECT, transaction }
  );
  const out = {};
  for (const r of rows) {
    const key = byHash.get(r.phone_hash);
    const field = HISTORY_OUTCOME[r.outcome];
    if (!key || !field) continue;
    out[key] = out[key] || zero();
    out[key][field] += r.n;
  }
  return out;
}

/**
 * { [orderId]: { pct, level, isNew, ok, returned, cancelled, closed, areaPct } }
 * for the store's orders among `orderIds`; an order with no phone has none.
 */
async function forOrders(workspaceId, orderIds) {
  const ids = [...new Set(orderIds)].slice(0, MAX_IDS);
  if (!ids.length) return {};
  const orders = await db.sequelize.query(
    `SELECT o.id, c.phone_normalized AS phone, ${GOVERNORATE_SQL} AS gov, ${STAGE_SQL} AS stage
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id${LATEST_SHIPMENT_JOIN}
      WHERE o.workspace_id = $workspaceId AND o.id = ANY($ids::uuid[])`,
    { bind: { workspaceId, ids }, type: QueryTypes.SELECT }
  );
  const withPhone = orders.filter((o) => phoneKey(o.phone));
  const phones = [...new Set(withPhone.map((o) => o.phone))];
  const [areas, platform, history] = await Promise.all([
    areaRates(workspaceId),
    platformCounts(phones),
    historyCounts([...new Set(withPhone.map((o) => phoneKey(o.phone)))]),
  ]);

  const out = {};
  for (const o of withPhone) {
    const own = platform[o.phone] || zero();
    const old = history[phoneKey(o.phone)] || zero();
    const counts = withoutSelf(
      { ok: own.ok + old.ok, returned: own.returned + old.returned, cancelled: own.cancelled + old.cancelled },
      o.stage
    );
    const area = o.gov && areas.by[o.gov] != null ? areas.by[o.gov] : areas.all;
    out[o.id] = score(counts, area);
  }
  return out;
}

/**
 * The numbers a new storefront order is judged by, before it exists: the
 * same chance the orders list shows (so the rule and the pill never
 * disagree), as `network: { rate, total }` for riskService.score and the
 * min_network_delivery_rate rule. null for a phone with no closed order
 * anywhere: a stranger is not a bad record, and neither acts on one.
 *
 * Read on the order's own connection, one after the other: a second one asked
 * for while the order holds the first is how a rush of orders empties the pool.
 */
async function networkFor(workspaceId, phoneNormalized, governorate = null, { transaction = null } = {}) {
  const key = phoneKey(phoneNormalized);
  if (!key) return null;
  const areas = await areaRates(workspaceId, transaction);
  const platform = await platformCounts([phoneNormalized], transaction);
  const history = await historyCounts([key], transaction);
  const own = platform[phoneNormalized] || zero();
  const old = history[key] || zero();
  const counts = { ok: own.ok + old.ok, returned: own.returned + old.returned, cancelled: own.cancelled + old.cancelled };
  const area = governorate && areas.by[governorate] != null ? areas.by[governorate] : areas.all;
  const odds = score(counts, area);
  return odds.isNew ? null : { rate: odds.pct, total: odds.closed, spamReports: 0 };
}

const schema = {
  params: Joi.object({ workspaceId: Joi.string().uuid().required() }),
  query: Joi.object({
    // Comma separated, one page of the orders list at most.
    ids: Joi.string()
      .pattern(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,99}$/i)
      .required(),
  }),
};

async function handler(req, res, next) {
  try {
    const odds = await forOrders(req.tenant.workspaceId, String(req.query.ids).split(','));
    res.json({ odds });
  } catch (err) {
    next(err);
  }
}

module.exports = { forOrders, networkFor, score, phoneKey, historyHash, schema, handler, PEPPER, WEIGHT, HIGH, MID };
