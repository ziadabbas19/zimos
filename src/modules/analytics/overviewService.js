'use strict';

const db = require('../../db/models');
const { ValidationError } = require('../../core/errors/AppError');
const { STAGE_SQL, LATEST_SHIPMENT_JOIN, countsAsSaleSql } = require('../orders/orderStage');
const { dayKey, rate, toNumber, salesDownToNetSql, DAY_MS } = require('./analyticsService');
const base = require('../currencies/baseAmounts');

/**
 * The dashboard home in one request (SPEC §15.1): every KPI for a range and
 * for the range before it, a per-day series for the sparklines, the
 * conversion funnel, the offers table and the "top" lists.
 *
 * Everything is aggregated in Postgres over indexed columns; nothing is
 * loaded into the API process. A day of the series also carries what its own
 * rates are worked out from, so any KPI can be drawn day by day. Definitions, so the numbers can be explained
 * to a merchant:
 *
 *   orders            placed orders that count as a sale (a prepaid order that
 *                     was never paid is an abandoned payment, not an order),
 *                     test orders excluded
 *   sales             total sales: totalAmount of all those orders, the cancelled ones too
 *   net sales         total sales - cancelled orders - orders that came back - refunds
 *   AOV               total sales ÷ orders
 *   confirmation rate confirmed COD orders ÷ COD orders whose call ended (only COD has a call)
 *   delivery rate     delivered ÷ parcels that ended (arrived, came back, could not be delivered)
 *   conversion rate   visits that ended in an order ÷ visits
 *   lost orders       what the Lost orders page lists as lost (lostOrderService), on the day of the shopper's last step
 *   lost rate         lost orders ÷ visits
 *
 * The lists under them (sources, governorates, products, funnels) count the
 * orders that still stand.
 */

const MAX_RANGE_DAYS = 366;
const DEFAULT_DAYS = 7;
const ENDED_STAGES = "('delivered', 'returned', 'delivery_failed')";

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

function resolveWindow({ from, to } = {}) {
  const end = to ? new Date(to) : new Date();
  let start = from ? new Date(from) : new Date(end.getTime() - DEFAULT_DAYS * DAY_MS);
  if (start >= end) throw new ValidationError([{ field: 'from', message: '"from" must be before "to"' }], 'Invalid query');
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY_MS) start = new Date(end.getTime() - MAX_RANGE_DAYS * DAY_MS);
  return { start, end };
}

/** Columns other modules add to `orders`; used when present, ignored until then. */
function orderColumns() {
  const attrs = db.Order.rawAttributes;
  return {
    notTest: attrs.isTest ? `AND o.${attrs.isTest.field || 'is_test'} = false` : '',
    unseen: attrs.isSeen ? `o.${attrs.isSeen.field || 'is_seen'} = false` : null,
  };
}

/** Every number of one window, plus its per-day rows. */
async function collectWindow(workspaceId, { start, end, tz, funnelId }) {
  const cols = orderColumns();
  const { lostSql, abandonMinutes } = require('../checkoutSessions/lostOrderService');
  const replacements = { workspaceId, start, end, tz, funnelId: funnelId || null, abandonMinutes: await abandonMinutes(workspaceId) };
  const run = (sql) => db.sequelize.query(sql, { replacements, type: db.Sequelize.QueryTypes.SELECT });
  const orderFunnel = funnelId ? 'AND o.funnel_id = :funnelId' : '';
  const eventFunnel = funnelId ? 'AND e.funnel_id = :funnelId' : '';
  const sale = countsAsSaleSql('o');
  const live = "(o.cancelled_at IS NULL AND o.confirmation_state <> 'rejected')";

  const ORDERS = `
    SELECT o.id, o.customer_id, o.created_at, ${base.totalSql('o')} AS total_amount, ${base.amountSql('discount_amount')} AS discount_amount, ${base.amountSql('amount_refunded')} AS amount_refunded,
           o.payment_method, o.confirmation_state, o.funnel_id, o.shipping_address_snapshot,
           ${live} AS live, ${STAGE_SQL} AS stage,
           ${cols.unseen || "(o.confirmation_state = 'pending' AND o.cancelled_at IS NULL)"} AS is_new,
           to_char(o.created_at AT TIME ZONE :tz, 'YYYY-MM-DD') AS day
      FROM orders o${LATEST_SHIPMENT_JOIN}
     WHERE o.workspace_id = :workspaceId AND o.created_at >= :start AND o.created_at < :end
       AND ${sale} ${cols.notTest} ${orderFunnel}`;

  const EVENTS = `
    SELECT coalesce(e.session_id, e.visitor_id) AS sid, e.event_name, e.metadata, e.created_at,
           to_char(e.created_at AT TIME ZONE :tz, 'YYYY-MM-DD') AS day
      FROM analytics_events e
     WHERE e.workspace_id = :workspaceId AND e.created_at >= :start AND e.created_at < :end ${eventFunnel}`;

  const ORDER_AGG = `
      count(*) AS orders,
      count(*) FILTER (WHERE live) AS live_orders,
      ${salesDownToNetSql('total_amount', 'amount_refunded')},
      count(*) FILTER (WHERE is_new) AS new_orders,
      count(*) FILTER (WHERE payment_method = 'cod' AND (confirmation_state = 'confirmed' OR NOT live)) AS decided,
      count(*) FILTER (WHERE payment_method = 'cod' AND confirmation_state = 'confirmed') AS confirmed,
      count(*) FILTER (WHERE stage IN ${ENDED_STAGES}) AS ended,
      count(*) FILTER (WHERE stage = 'delivered') AS delivered`;
  // A funnel checkout stores its funnel in the session's attribution.
  const lostFunnel = funnelId ? "AND cs.attribution->>'funnelId' = :funnelId" : '';
  const LOST = `
    SELECT to_char(cs.last_activity_at AT TIME ZONE :tz, 'YYYY-MM-DD') AS day
      FROM checkout_sessions cs
     WHERE cs.workspace_id = :workspaceId AND cs.last_activity_at >= :start AND cs.last_activity_at < :end
       AND ${lostSql(':abandonMinutes')} ${lostFunnel}`;

  // Event numbers: whole days from analytics_daily, the edges from raw events (analyticsDaily.js).
  const events = require('./analyticsDaily').eventNumbers(workspaceId, { start, end, tz, funnelId });
  const [orderDays, [eventTotals], eventDays, lostDays, customerDays, profitDays] = await Promise.all([
    // Every order is on one day and every measure adds up: the totals are these rows' sums, not a second read of the same orders.
    run(`WITH ord AS (${ORDERS}) SELECT day, ${ORDER_AGG} FROM ord GROUP BY day`),
    events.then((e) => [e.total]),
    events.then((e) => e.days),
    run(`WITH lost AS (${LOST}) SELECT day, count(*) AS lost FROM lost GROUP BY day`),
    // New = the customer's first ever order falls inside the window. Each buyer is
    // counted once, on the day of their first order in it, so the days add up to the total.
    run(`
      WITH ord AS (${ORDERS}),
           buyers AS (SELECT customer_id, min(created_at) AS bought_at FROM ord GROUP BY customer_id)
      SELECT to_char(b.bought_at AT TIME ZONE :tz, 'YYYY-MM-DD') AS day,
             count(*) FILTER (WHERE f.first_at >= :start) AS new_customers,
             count(*) FILTER (WHERE f.first_at < :start) AS returning_customers
        FROM buyers b
        JOIN LATERAL (
          SELECT min(x.created_at) AS first_at FROM orders x
           WHERE x.workspace_id = :workspaceId AND x.customer_id = b.customer_id
        ) f ON TRUE
       GROUP BY 1`),
    // Delivered item revenue − discounts − cost of goods − refunds. Replaced by
    // the full P&L (pnlService) once it is present.
    run(`
      WITH ord AS (${ORDERS})
      SELECT ord.day, sum(coalesce(l.revenue, 0) - coalesce(l.cost, 0) - ord.discount_amount - ord.amount_refunded) AS net
        FROM ord
        LEFT JOIN LATERAL (
          SELECT sum(i.line_total_amount) AS revenue, sum(coalesce(i.unit_cost_amount, 0) * i.quantity) AS cost
            FROM order_items i WHERE i.order_id = ord.id
        ) l ON TRUE
       WHERE ord.stage = 'delivered'
       GROUP BY ord.day`),
  ]);

  const days = new Map();
  const blank = (date) => ({
    date, visits: 0, orders: 0, sales: 0, netSales: 0, addToCart: 0, checkouts: 0, crossSell: 0, lost: 0, leads: 0,
    confirmed: 0, delivered: 0, liveOrders: 0, decided: 0, ended: 0, purchases: 0,
    newCustomers: 0, returningCustomers: 0, netProfit: 0,
  });
  for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) {
    const key = dayKey(new Date(t), tz);
    days.set(key, blank(key));
  }
  const lastKey = dayKey(new Date(end.getTime() - 1), tz);
  if (!days.has(lastKey)) days.set(lastKey, blank(lastKey));
  const at = (key) => {
    if (!days.has(key)) days.set(key, blank(key));
    return days.get(key);
  };
  const orderTotals = {
    orders: 0, sales: 0, cancelled_sales: 0, returned_sales: 0, refunds: 0, net_sales: 0,
    new_orders: 0, decided: 0, confirmed: 0, ended: 0, delivered: 0,
  };
  for (const r of orderDays) {
    for (const key of Object.keys(orderTotals)) orderTotals[key] += toNumber(r[key]);
    const d = at(r.day);
    d.orders = toNumber(r.orders);
    d.sales = toNumber(r.sales);
    d.netSales = toNumber(r.net_sales);
    d.confirmed = toNumber(r.confirmed);
    d.delivered = toNumber(r.delivered);
    // What the day's rates are worked out from.
    d.liveOrders = toNumber(r.live_orders);
    d.decided = toNumber(r.decided);
    d.ended = toNumber(r.ended);
  }
  for (const r of eventDays) {
    const d = at(r.day);
    d.visits = toNumber(r.visits);
    d.addToCart = toNumber(r.add_to_cart);
    d.checkouts = toNumber(r.checkouts);
    d.crossSell = toNumber(r.cross_sell);
    d.leads = toNumber(r.leads);
    d.purchases = toNumber(r.purchase_sessions);
  }
  let newCustomers = 0;
  let returningCustomers = 0;
  // An order with no customer on it is nobody's first and nobody's return.
  for (const r of customerDays) {
    const d = at(r.day);
    d.newCustomers = toNumber(r.new_customers);
    d.returningCustomers = toNumber(r.returning_customers);
    newCustomers += d.newCustomers;
    returningCustomers += d.returningCustomers;
  }
  let netProfit = 0;
  for (const r of profitDays) {
    at(r.day).netProfit = toNumber(r.net);
    netProfit += toNumber(r.net);
  }
  let lost = 0;
  for (const r of lostDays) {
    at(r.day).lost = toNumber(r.lost);
    lost += toNumber(r.lost);
  }

  const { orders, sales } = orderTotals;
  const visits = toNumber(eventTotals.visits);
  return {
    totals: {
      visits,
      orders,
      sales,
      cancelledSales: orderTotals.cancelled_sales,
      returnedSales: orderTotals.returned_sales,
      refunds: orderTotals.refunds,
      netSales: orderTotals.net_sales,
      averageOrderValue: orders > 0 ? Math.round(sales / orders) : 0,
      addToCart: toNumber(eventTotals.add_to_cart),
      checkouts: toNumber(eventTotals.checkouts),
      crossSellAdds: toNumber(eventTotals.cross_sell),
      newOrders: orderTotals.new_orders,
      lostOrders: lost,
      conversionRate: rate(toNumber(eventTotals.purchase_sessions), visits),
      lostRate: rate(lost, visits),
      netProfit,
      newCustomers,
      returningCustomers,
      leads: toNumber(eventTotals.leads),
      confirmationRate: rate(orderTotals.confirmed, orderTotals.decided),
      deliveryRate: rate(orderTotals.delivered, orderTotals.ended),
    },
    funnelSessions: {
      visits,
      cart: toNumber(eventTotals.cart_sessions),
      checkout: toNumber(eventTotals.checkout_sessions),
      purchase: toNumber(eventTotals.purchase_sessions),
    },
    series: Array.from(days.values()).sort((a, b) => (a.date < b.date ? -1 : 1)),
    sql: { ORDERS, EVENTS, run },
  };
}

const firstImage = (media) => {
  const first = (Array.isArray(media) ? media : []).find((m) => m && typeof m.url === 'string' && m.url);
  return first ? first.url : null;
};

/** The lists under the cards — for the current window only. */
async function collectBreakdowns({ ORDERS, EVENTS, run }) {
  const FIRSTS = `
    SELECT DISTINCT ON (e.sid) e.sid,
           coalesce(nullif(x.source, ''), nullif(x.referrer_domain, ''), 'direct') AS source,
           nullif(x.medium, '') AS medium,
           coalesce(nullif(s.device, ''), nullif(x.metadata->>'device', ''), 'unknown') AS device
      FROM ev e
      JOIN analytics_events x ON x.workspace_id = :workspaceId
       AND coalesce(x.session_id, x.visitor_id) = e.sid AND x.created_at = e.created_at
      LEFT JOIN analytics_sessions s ON s.id = x.session_id AND s.workspace_id = x.workspace_id
     ORDER BY e.sid, e.created_at`;
  const [offers, sources, governorates, devices, products, funnels] = await Promise.all([
    run(`
      WITH ord AS (${ORDERS})
      SELECT CASE WHEN i.is_upsell THEN 'upsell' WHEN i.is_order_bump THEN 'bump' ELSE 'bundle' END AS type,
             count(DISTINCT ord.id) AS orders, coalesce(sum(i.quantity), 0) AS quantity,
             coalesce(sum(i.line_total_amount), 0) AS total
        FROM ord JOIN order_items i ON i.order_id = ord.id
       WHERE ord.live AND (i.is_upsell OR i.is_order_bump OR i.offer_id IS NOT NULL)
       GROUP BY 1`),
    run(`
      WITH ev AS (${EVENTS}), firsts AS (${FIRSTS}),
           bought AS (
             SELECT DISTINCT coalesce(p.session_id, p.visitor_id) AS sid, p.order_id
               FROM analytics_events p
              WHERE p.workspace_id = :workspaceId AND p.created_at >= :start AND p.created_at < :end
                AND p.event_name = 'purchase' AND p.order_id IS NOT NULL)
      SELECT f.source, f.medium, count(DISTINCT f.sid) AS visits,
             count(DISTINCT b.order_id) AS orders,
             coalesce(sum(t.total), 0) AS sales
        FROM firsts f
        LEFT JOIN bought b ON b.sid = f.sid
        LEFT JOIN LATERAL (
          SELECT o.total_amount AS total FROM orders o
           WHERE o.id = b.order_id AND o.workspace_id = :workspaceId AND o.cancelled_at IS NULL
             AND o.confirmation_state <> 'rejected'
        ) t ON TRUE
       GROUP BY f.source, f.medium
       ORDER BY visits DESC, orders DESC, f.source
       LIMIT 8`),
    run(`
      WITH ord AS (${ORDERS})
      SELECT coalesce(nullif(shipping_address_snapshot->>'governorate', ''), nullif(shipping_address_snapshot->>'city', '')) AS name,
             count(*) AS orders, coalesce(sum(total_amount), 0) AS sales
        FROM ord
       WHERE live
       GROUP BY 1
      HAVING coalesce(nullif(shipping_address_snapshot->>'governorate', ''), nullif(shipping_address_snapshot->>'city', '')) IS NOT NULL
       ORDER BY orders DESC, sales DESC
       LIMIT 8`),
    run(`
      WITH ev AS (${EVENTS}), firsts AS (${FIRSTS})
      SELECT device, count(*) AS visits FROM firsts GROUP BY device ORDER BY visits DESC, device`),
    run(`
      WITH ord AS (${ORDERS}), top AS (
        SELECT i.product_id, max(i.product_name_snapshot) AS name,
               coalesce(sum(i.quantity), 0) AS quantity, coalesce(sum(i.line_total_amount), 0) AS sales
          FROM ord JOIN order_items i ON i.order_id = ord.id
         WHERE ord.live
         GROUP BY coalesce(i.product_id::text, i.product_name_snapshot), i.product_id
         ORDER BY quantity DESC, sales DESC
         LIMIT 8)
      -- The picture is read for the eight that are shown, not for every line sold.
      SELECT top.*, p.media
        FROM top LEFT JOIN products p ON p.id = top.product_id AND p.workspace_id = :workspaceId
       ORDER BY top.quantity DESC, top.sales DESC`),
    run(`
      WITH ord AS (${ORDERS})
      SELECT f.id, f.name, count(*) AS orders, coalesce(sum(ord.total_amount), 0) AS sales
        -- This store's funnels only: an order naming a funnel id of another
        -- store shows no funnel row (it still counts in the totals above).
        FROM ord JOIN funnels f ON f.id = ord.funnel_id AND f.workspace_id = :workspaceId
       WHERE ord.live
       GROUP BY f.id, f.name
       ORDER BY sales DESC, orders DESC
       LIMIT 8`),
  ]);
  const byType = new Map(offers.map((r) => [r.type, r]));
  return {
    offers: ['bundle', 'bump', 'upsell'].map((type) => {
      const r = byType.get(type) || {};
      return { type, orders: toNumber(r.orders), quantity: toNumber(r.quantity), total: toNumber(r.total) };
    }),
    topSources: sources.map((r) => ({
      source: r.source, medium: r.medium, visits: toNumber(r.visits), orders: toNumber(r.orders), sales: toNumber(r.sales),
    })),
    topGovernorates: governorates.map((r) => ({ name: r.name, orders: toNumber(r.orders), sales: toNumber(r.sales) })),
    devices: devices.map((r) => ({ device: r.device, visits: toNumber(r.visits) })),
    topProducts: products.map((r) => ({
      productId: r.product_id, name: r.name, imageUrl: firstImage(r.media), quantity: toNumber(r.quantity), sales: toNumber(r.sales),
    })),
    topFunnels: funnels.map((r) => ({ funnelId: r.id, name: r.name, orders: toNumber(r.orders), sales: toNumber(r.sales) })),
  };
}

/** The P&L's own net profit on each day of a series. */
function putDailyProfit(series, pnl) {
  const byDay = new Map(pnl.rows.map((row) => [row.key, row.actual.netProfit]));
  for (const day of series) day.netProfit = byDay.get(day.date) || 0;
}

const MONEY_METRICS = ['sales', 'cancelledSales', 'returnedSales', 'refunds', 'netSales', 'averageOrderValue', 'netProfit'];

async function getOverview(workspaceId, query = {}) {
  const { start, end } = resolveWindow(query);
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['defaultCurrency', 'timezone'] });
  const tz = validTimeZone((workspace && workspace.timezone) || 'UTC');
  const funnelId = query.funnelId || null;
  if (funnelId) {
    const funnel = await db.Funnel.findOne({ where: { id: funnelId, workspaceId }, attributes: ['id'] });
    if (!funnel) throw new ValidationError([{ field: 'funnelId', message: 'unknown funnel' }], 'Invalid query');
  }
  const compare = query.compare !== 'none';
  const span = end.getTime() - start.getTime();
  const previousWindow = { start: new Date(start.getTime() - span), end: start };

  const [current, previous] = await Promise.all([
    collectWindow(workspaceId, { start, end, tz, funnelId }),
    compare ? collectWindow(workspaceId, { ...previousWindow, tz, funnelId }) : Promise.resolve(null),
  ]);
  const breakdowns = await collectBreakdowns(current.sql);

  // Net profit is the real one (modules/profit): delivered revenue after goods,
  // both shipping legs, fees and ad spend. The P&L has no funnel split, so a
  // funnel-filtered overview keeps the simple estimate computed above.
  if (!funnelId) {
    const { getPnl } = require('../profit/pnlService');
    const [now, before] = await Promise.all([
      getPnl(workspaceId, { from: start, to: end }),
      compare ? getPnl(workspaceId, { from: previousWindow.start, to: previousWindow.end }) : Promise.resolve(null),
    ]);
    current.totals.netProfit = now.totals.actual.netProfit;
    putDailyProfit(current.series, now);
    if (previous && before) {
      previous.totals.netProfit = before.totals.actual.netProfit;
      putDailyProfit(previous.series, before);
    }
  }

  const metrics = {};
  for (const [key, value] of Object.entries(current.totals)) {
    metrics[key] = { value, previous: previous ? previous.totals[key] : null };
  }
  const f = current.funnelSessions;
  const funnel = [
    { step: 'visits', sessions: f.visits },
    { step: 'cart', sessions: f.cart },
    { step: 'checkout', sessions: f.checkout },
    { step: 'purchase', sessions: f.purchase },
  ].map((row, i, all) => ({
    ...row,
    rateOfVisits: rate(row.sessions, f.visits),
    rateOfPrevious: i === 0 ? null : rate(row.sessions, all[i - 1].sessions),
  }));

  const baseCurrency = (workspace && workspace.defaultCurrency) || 'EGP';
  const currency = baseCurrency;

  return {
    range: { from: start.toISOString(), to: end.toISOString(), timeZone: tz },
    previousRange: compare
      ? { from: previousWindow.start.toISOString(), to: previousWindow.end.toISOString() }
      : null,
    funnelId,
    currency,
    baseCurrency,
    moneyMetrics: MONEY_METRICS,
    metrics,
    series: current.series,
    // The days before, for a chart's second line: they are worked out for the comparison already.
    previousSeries: previous ? previous.series : null,
    funnel,
    ...breakdowns,
  };
}

module.exports = { getOverview, resolveWindow, collectWindow, collectBreakdowns };
