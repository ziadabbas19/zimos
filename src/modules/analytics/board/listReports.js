'use strict';

const { rate, toNumber, DAY_MS } = require('../analyticsService');
const { context, windowSql, autoUnit, SHIPPED_STAGES } = require('../reportsService');
const { STOCK_SQL } = require('../orderProductReports');
const { countsAsSaleSql } = require('../../orders/orderStage');
const { PERMISSIONS } = require('../../../core/security/permissions');

/**
 * The reports in the Analytics page's list that are neither a number over
 * time nor a number split one way (those are the explorer's): who came back,
 * what was bought together, how long an order takes, what a product earns.
 *
 * Each is one query and the columns it answers, so the page draws any of them
 * the same way. A column's type says how to read it:
 *
 *   money     minor units        rate   a percentage, null with nothing to be a share of
 *   hours, days, decimal         numbers with a fraction, null when unknown
 *   bucket    a point in time in the store's own clock ("2026-12-01T00:00")
 *   order, customer, product     a name; `<key>Id` beside it is what it opens
 *   word      a code the page names; text, count, date as they are
 *
 * Which orders count and what "live" and "delivered" mean is reportsService's.
 */

const LIMIT = 500;
const RETURNED = "('returned', 'delivery_failed')";
const { FINANCIAL_REPORTS_VIEW, ORDERS_VIEW, CUSTOMERS_VIEW } = PERMISSIONS;

// A report over time runs twice: once in its buckets, once with the whole range
// as a single one (:whole). That one row is the period's own figures: a visitor
// of two days is one visitor, and a rate or a median is not the days averaged.
const LOCAL = (column) => `CASE WHEN :whole THEN timestamp 'epoch' ELSE date_trunc(:unit, ${column} AT TIME ZONE :tz) END`;
const BUCKETS = `
      SELECT timestamp 'epoch' AS b WHERE :whole
      UNION ALL
      SELECT generate_series(date_trunc(:unit, CAST(:start AS timestamptz) AT TIME ZONE :tz),
                             date_trunc(:unit, (CAST(:end AS timestamptz) - interval '1 second') AT TIME ZONE :tz),
                             CAST(:step AS interval)) AS b WHERE NOT :whole`;
const BUCKET = `to_char(buckets.b, 'YYYY-MM-DD"T"HH24:MI') AS bucket`;
const HOURS = (from, to) => `extract(epoch FROM (${to} - ${from})) / 3600`;
const MEDIAN = (value, filter) => `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${value}) FILTER (WHERE ${filter})`;

// The lines of live orders with what they cost. A line sold before its variant
// had a cost has none: it is counted apart, never as a cost of zero.
const COSTED = `
      SELECT i.order_id, i.product_id, i.variant_id, i.product_name_snapshot AS name, i.variant_options_snapshot AS options,
             i.quantity AS units, i.line_total_amount AS sales, i.unit_cost_amount * i.quantity AS cost
        FROM ord JOIN order_items i ON i.order_id = ord.id
       WHERE ord.live`;
const PROFIT = `
             sum(units) AS units, coalesce(sum(sales) FILTER (WHERE cost IS NOT NULL), 0) AS sales, sum(cost) AS cost,
             coalesce(sum(sales) FILTER (WHERE cost IS NULL), 0) AS "salesWithoutCost"`;
const BY_PROFIT = 'coalesce(sum(sales) FILTER (WHERE cost IS NOT NULL), 0) - sum(cost) DESC NULLS LAST';
const PROFIT_COLUMNS = { sales: 'money', cost: 'money', profit: 'money', margin: 'rate', salesWithoutCost: 'money' };
const withProfit = (r) => {
  if (r.cost === null) return { ...r, sales: null, profit: null, margin: null };
  const profit = r.sales - r.cost;
  return { ...r, profit, margin: rate(profit, r.sales) };
};

// Every order that stands, of the range's buyers: when they first bought, and what they bought in all.
const BUYERS = `
      SELECT p.customer_id, min(p.created_at) AS first_at, max(p.created_at) AS last_at, count(*) AS orders, sum(p.total_amount) AS sales
        FROM orders p
       WHERE p.workspace_id = :workspaceId AND p.customer_id IN (SELECT customer_id FROM ord WHERE live)
         AND p.cancelled_at IS NULL AND p.confirmation_state <> 'rejected' AND ${countsAsSaleSql('p')}
       GROUP BY 1`;
const customersWho = (condition) => ({
  needs: CUSTOMERS_VIEW,
  columns: { customer: 'customer', orders: 'count', sales: 'money', lastOrder: 'date' },
  sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}), buyers AS (${BUYERS})
    SELECT c.id AS "customerId", coalesce(nullif(c.full_name, ''), c.phone_normalized) AS customer,
           b.orders, b.sales, b.last_at AS "lastOrder"
      FROM buyers b JOIN customers c ON c.id = b.customer_id AND c.workspace_id = :workspaceId
     WHERE ${condition}
     ORDER BY b.sales DESC, c.id LIMIT ${LIMIT}`,
});

/** What was typed, as the shopper typed it: the address's own "%D9%81…" and "+" undone. */
function searched(text) {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' ')).trim().toLowerCase();
  } catch {
    return '';
  }
}

const REPORTS = {
  // ------------------------------------------------------------- behaviour
  visits_over_time: {
    columns: { bucket: 'bucket', sessions: 'count', visitors: 'count', bounceRate: 'rate', pagesPerVisit: 'decimal' },
    // A bounce: a visit of one page where nothing else happened.
    sql: ({ EVENTS }) => `
    WITH ev AS (${EVENTS}),
         visits AS (
           SELECT sid, min(visitor_id) AS visitor, min(created_at) AS at,
                  count(*) FILTER (WHERE event_name = 'page_view') AS pages, count(DISTINCT event_name) AS kinds
             FROM ev GROUP BY 1),
         v AS (
           SELECT ${LOCAL('at')} AS b, count(*) AS sessions, count(DISTINCT coalesce(visitor, sid)) AS visitors,
                  count(*) FILTER (WHERE pages <= 1 AND kinds = 1) AS bounced, sum(pages) AS pages
             FROM visits GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(v.sessions, 0) AS sessions, coalesce(v.visitors, 0) AS visitors,
           v.bounced * 100.0 / v.sessions AS "bounceRate", v.pages::numeric / v.sessions AS "pagesPerVisit"
      FROM buckets LEFT JOIN v ON v.b = buckets.b ORDER BY buckets.b`,
  },
  checkout_over_time: {
    columns: { bucket: 'bucket', sessions: 'count', carts: 'count', checkouts: 'count', purchases: 'count', cartRate: 'rate', checkoutRate: 'rate' },
    sql: ({ EVENTS, ORDERS, BOUGHT }) => `
    WITH ev AS (${EVENTS}), ord AS (${ORDERS}), bought AS (${BOUGHT}),
         visits AS (
           SELECT sid, min(created_at) AS at, bool_or(event_name = 'add_to_cart') AS cart,
                  bool_or(event_name = 'begin_checkout') AS checkout
             FROM ev GROUP BY 1),
         v AS (
           SELECT ${LOCAL('at')} AS b, count(*) AS sessions, count(*) FILTER (WHERE cart) AS carts,
                  count(*) FILTER (WHERE checkout) AS checkouts,
                  count(*) FILTER (WHERE checkout AND sid IN (SELECT sid FROM bought)) AS purchases
             FROM visits GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(v.sessions, 0) AS sessions, coalesce(v.carts, 0) AS carts,
           coalesce(v.checkouts, 0) AS checkouts, coalesce(v.purchases, 0) AS purchases,
           v.carts * 100.0 / v.sessions AS "cartRate", v.purchases * 100.0 / nullif(v.checkouts, 0) AS "checkoutRate"
      FROM buckets LEFT JOIN v ON v.b = buckets.b ORDER BY buckets.b`,
  },
  searches: {
    columns: { query: 'text', searches: 'count', openedProduct: 'count', openRate: 'rate', orders: 'count', conversionRate: 'rate' },
    // A search is a page of the shop opened with its search box filled (?q=).
    // `openedProduct`: a product was opened after it, in the same visit.
    sql: ({ EVENTS, ORDERS, BOUGHT }) => `
    WITH ev AS (${EVENTS}), ord AS (${ORDERS}), bought AS (${BOUGHT})
    SELECT s.q AS query, count(*) AS searches, count(*) FILTER (WHERE seen.at > s.at) AS "openedProduct",
           count(*) FILTER (WHERE s.sid IN (SELECT sid FROM bought)) AS orders
      FROM (SELECT sid, substring('&' || url_query FROM '&q=([^&]+)') AS q, min(created_at) AS at
              FROM ev WHERE event_name = 'page_view' GROUP BY 1, 2) s
      LEFT JOIN (SELECT sid, max(created_at) AS at FROM ev WHERE event_name = 'view_content' GROUP BY 1) seen ON seen.sid = s.sid
     WHERE s.q IS NOT NULL
     GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 2000`,
    // The same words reach the address written in more than one way.
    finish: (rows) => {
      const byText = new Map();
      for (const row of rows) {
        const query = searched(row.query);
        if (!query) continue;
        const kept = byText.get(query) || { query, searches: 0, openedProduct: 0, orders: 0 };
        kept.searches += row.searches;
        kept.openedProduct += row.openedProduct;
        kept.orders += row.orders;
        byText.set(query, kept);
      }
      return [...byText.values()]
        .sort((a, b) => b.searches - a.searches)
        .slice(0, LIMIT)
        .map((row) => ({ ...row, openRate: rate(row.openedProduct, row.searches), conversionRate: rate(row.orders, row.searches) }));
    },
  },

  // ------------------------------------------------------------- marketing
  path_to_purchase: {
    columns: { source: 'word', orders: 'count', medianVisits: 'decimal', medianDays: 'decimal' },
    // From the visitor's first visit in the 90 days before the order.
    sql: ({ EVENTS, ORDERS }) => `
    WITH ev AS (${EVENTS}), ord AS (${ORDERS}),
         buys AS (
           SELECT DISTINCT ON (ev.order_id) ev.order_id, ev.visitor_id, ev.created_at
             FROM ev JOIN ord ON ord.id = ev.order_id AND ord.live
            WHERE ev.event_name = 'purchase' AND ev.visitor_id IS NOT NULL
            ORDER BY ev.order_id, ev.created_at),
         -- One pass over the buyers' events, not one per order.
         seen AS (
           SELECT e.visitor_id, coalesce(e.session_id, e.visitor_id) AS sid, min(e.created_at) AS at,
                  (array_agg(coalesce(nullif(e.source, ''), nullif(e.referrer_domain, ''), 'direct') ORDER BY e.created_at, e.id))[1] AS source
             FROM analytics_events e
            WHERE e.workspace_id = :workspaceId AND e.visitor_id IN (SELECT visitor_id FROM buys)
              AND e.created_at > CAST(:start AS timestamptz) - interval '90 days' AND e.created_at < :end
            GROUP BY 1, 2),
         paths AS (
           SELECT b.order_id, b.created_at, min(seen.at) AS first_at, count(*) AS visits, (array_agg(seen.source ORDER BY seen.at))[1] AS source
             FROM buys b JOIN seen ON seen.visitor_id = b.visitor_id AND seen.at <= b.created_at AND seen.at > b.created_at - interval '90 days'
            GROUP BY 1, 2)
    SELECT source, count(*) AS orders, percentile_cont(0.5) WITHIN GROUP (ORDER BY visits) AS "medianVisits",
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ${HOURS('first_at', 'created_at')} / 24) AS "medianDays"
      FROM paths GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${LIMIT}`,
  },

  // ------------------------------------------------------------- customers
  new_customers_over_time: {
    columns: { bucket: 'bucket', newCustomers: 'count', returningCustomers: 'count', newSales: 'money', returningSales: 'money' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}), buyers AS (${BUYERS}),
         o AS (
           SELECT ${LOCAL('ord.created_at')} AS b, ord.customer_id, ord.total, ord.created_at <= buyers.first_at AS is_new
             FROM ord JOIN buyers ON buyers.customer_id = ord.customer_id WHERE ord.live),
         g AS (
           SELECT b, count(DISTINCT customer_id) FILTER (WHERE is_new) AS n, count(DISTINCT customer_id) FILTER (WHERE NOT is_new) AS r,
                  sum(total) FILTER (WHERE is_new) AS ns, sum(total) FILTER (WHERE NOT is_new) AS rs
             FROM o GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(g.n, 0) AS "newCustomers", coalesce(g.r, 0) AS "returningCustomers",
           coalesce(g.ns, 0) AS "newSales", coalesce(g.rs, 0) AS "returningSales"
      FROM buckets LEFT JOIN g ON g.b = buckets.b ORDER BY buckets.b`,
  },
  customers_by_place: {
    columns: { place: 'place', customers: 'count', orders: 'count', sales: 'money', averageOrderValue: 'money' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT governorate AS place, count(DISTINCT customer_id) AS customers, count(*) AS orders,
           sum(total) AS sales, round(avg(total)) AS "averageOrderValue"
      FROM ord WHERE live GROUP BY 1 ORDER BY 2 DESC, 4 DESC LIMIT ${LIMIT}`,
  },
  one_time_customers: customersWho('b.orders = 1'),
  returning_customers: customersWho('b.orders > 1'),

  // --------------------------------------------------------------- finances
  sales_by_order: {
    needs: ORDERS_VIEW,
    columns: { order: 'order', date: 'date', total: 'money', grossSales: 'money', discounts: 'money', shipping: 'money', taxes: 'money', refunds: 'money' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT ord.id AS "orderId", o.order_number AS "order", ord.created_at AS date, ord.total, ord.subtotal AS "grossSales",
           ord.discount AS discounts, ord.shipping, ord.tax AS taxes, ord.refunded AS refunds
      FROM ord JOIN orders o ON o.id = ord.id
     WHERE ord.live ORDER BY ord.created_at DESC, ord.id LIMIT ${LIMIT}`,
  },
  sales_by_customer: {
    needs: CUSTOMERS_VIEW,
    columns: { customer: 'customer', sales: 'money', orders: 'count', averageOrderValue: 'money', refunds: 'money' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT c.id AS "customerId", coalesce(nullif(c.full_name, ''), c.phone_normalized) AS customer, sum(ord.total) AS sales,
           count(*) AS orders, round(avg(ord.total)) AS "averageOrderValue", sum(ord.refunded) AS refunds
      FROM ord JOIN customers c ON c.id = ord.customer_id AND c.workspace_id = :workspaceId
     WHERE ord.live GROUP BY c.id ORDER BY 3 DESC, c.id LIMIT ${LIMIT}`,
  },
  discount_codes: {
    columns: { code: 'text', orders: 'count', discounts: 'money', sales: 'money', averageOrderValue: 'money' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT d.code, count(DISTINCT ord.id) AS orders, sum(r.amount_allocated) AS discounts,
           sum(ord.total) AS sales, round(avg(ord.total)) AS "averageOrderValue"
      FROM ord
      JOIN discount_redemptions r ON r.order_id = ord.id AND r.workspace_id = :workspaceId
      JOIN discounts d ON d.id = r.discount_id
     WHERE ord.live GROUP BY d.id, d.code ORDER BY 2 DESC, 3 DESC LIMIT ${LIMIT}`,
  },
  profit_by_product: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { product: 'product', profit: 'money', units: 'count', ...PROFIT_COLUMNS },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}), lines AS (${COSTED})
    SELECT product_id AS "productId", max(name) AS product, ${PROFIT}
      FROM lines WHERE product_id IS NOT NULL
     GROUP BY 1 ORDER BY ${BY_PROFIT}, 1 LIMIT ${LIMIT}`,
    finish: (rows) => rows.map(withProfit),
  },
  profit_by_variant: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { product: 'product', variant: 'text', profit: 'money', units: 'count', ...PROFIT_COLUMNS },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}), lines AS (${COSTED})
    SELECT product_id AS "productId", max(name) AS product, max(options::text) AS variant, ${PROFIT}
      FROM lines WHERE variant_id IS NOT NULL
     GROUP BY variant_id, 1 ORDER BY ${BY_PROFIT}, variant_id LIMIT ${LIMIT}`,
    finish: (rows) =>
      rows.map((r) => ({
        ...withProfit(r),
        variant: Object.values(JSON.parse(r.variant || '{}') || {})
          .filter((v) => typeof v === 'string')
          .join(' / '),
      })),
  },
  profit_by_order: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { order: 'order', date: 'date', profit: 'money', units: 'count', ...PROFIT_COLUMNS },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}), lines AS (${COSTED})
    SELECT o.id AS "orderId", o.order_number AS "order", o.created_at AS date, ${PROFIT}
      FROM lines JOIN orders o ON o.id = lines.order_id
     GROUP BY o.id ORDER BY o.created_at DESC, o.id LIMIT ${LIMIT}`,
    finish: (rows) => rows.map(withProfit),
  },
  payments_by_provider: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { provider: 'provider', method: 'word', amount: 'money', attempts: 'count', paid: 'count', successRate: 'rate' },
    // Paid stays paid here when it is refunded later: refunds are their own report.
    sql: () => `
    SELECT provider_code AS provider, method, count(*) AS attempts, count(*) FILTER (WHERE ok) AS paid,
           count(*) FILTER (WHERE ok) * 100.0 / count(*) AS "successRate", coalesce(sum(amount) FILTER (WHERE ok), 0) AS amount
      FROM (SELECT p.provider_code, p.method, p.amount, p.status IN ('captured', 'refunded', 'partially_refunded') AS ok
              FROM payments p JOIN orders o ON o.id = p.order_id AND NOT o.is_test
             WHERE p.workspace_id = :workspaceId AND p.created_at >= :start AND p.created_at < :end
               AND p.mode IS DISTINCT FROM 'test') tried
     GROUP BY 1, 2 ORDER BY 6 DESC, 3 DESC, 1 LIMIT ${LIMIT}`,
  },
  refunds_over_time: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { bucket: 'bucket', refundAmount: 'money', refunds: 'count' },
    sql: () => `
    WITH r AS (
           SELECT ${LOCAL('coalesce(r.processed_at, r.created_at)')} AS b, count(*) AS n, sum(r.amount) AS amount
             FROM refunds r JOIN orders o ON o.id = r.order_id AND NOT o.is_test
            WHERE r.workspace_id = :workspaceId AND r.status = 'processed'
              AND coalesce(r.processed_at, r.created_at) >= :start AND coalesce(r.processed_at, r.created_at) < :end
            GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(r.n, 0) AS refunds, coalesce(r.amount, 0) AS "refundAmount"
      FROM buckets LEFT JOIN r ON r.b = buckets.b ORDER BY buckets.b`,
  },
  gift_cards_over_time: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { bucket: 'bucket', issued: 'money', cards: 'count' },
    sql: () => `
    WITH g AS (
           SELECT ${LOCAL('created_at')} AS b, count(*) AS n, sum(initial_amount) AS amount
             FROM gift_cards WHERE workspace_id = :workspaceId AND created_at >= :start AND created_at < :end GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(g.n, 0) AS cards, coalesce(g.amount, 0) AS issued
      FROM buckets LEFT JOIN g ON g.b = buckets.b ORDER BY buckets.b`,
  },
  gift_card_balance: {
    needs: FINANCIAL_REPORTS_VIEW,
    now: true,
    columns: { status: 'word', balance: 'money', issued: 'money', cards: 'count' },
    sql: () => `
    SELECT CASE WHEN status <> 'active' THEN status WHEN expires_at <= now() THEN 'expired' WHEN balance_amount <= 0 THEN 'empty' ELSE status END AS status,
           count(*) AS cards, sum(initial_amount) AS issued, sum(balance_amount) AS balance
      FROM gift_cards WHERE workspace_id = :workspaceId GROUP BY 1 ORDER BY 4 DESC, 1`,
  },
  store_credit_balance: {
    needs: CUSTOMERS_VIEW,
    now: true,
    columns: { customer: 'customer', balance: 'money' },
    sql: () => `
    SELECT id AS "customerId", coalesce(nullif(full_name, ''), phone_normalized) AS customer, store_credit_amount AS balance
      FROM customers WHERE workspace_id = :workspaceId AND store_credit_amount > 0
     ORDER BY store_credit_amount DESC, id LIMIT ${LIMIT}`,
  },

  // ------------------------------------------------------------------ stock
  abc_products: {
    columns: { product: 'product', grade: 'text', sales: 'money', units: 'count', share: 'rate', runningShare: 'rate' },
    // A: the products that make the first 80% of the sales. B: the next 15%. C: the rest.
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}),
         sold AS (
           SELECT i.product_id, max(i.product_name_snapshot) AS name, sum(i.quantity) AS units, sum(i.line_total_amount) AS sales
             FROM ord JOIN order_items i ON i.order_id = ord.id
            WHERE ord.live AND i.product_id IS NOT NULL GROUP BY 1),
         shares AS (
           SELECT sold.*, sales * 100.0 / nullif(sum(sales) OVER (), 0) AS share,
                  sum(sales) OVER (ORDER BY sales DESC, product_id) * 100.0 / nullif(sum(sales) OVER (), 0) AS running
             FROM sold)
    SELECT product_id AS "productId", name AS product,
           CASE WHEN running - share < 80 THEN 'A' WHEN running - share < 95 THEN 'B' ELSE 'C' END AS grade,
           units, sales, share, running AS "runningShare"
      FROM shares ORDER BY sales DESC, product_id LIMIT ${LIMIT}`,
  },
  stock_cover: {
    columns: { product: 'product', daysLeft: 'days', available: 'count', units: 'count', perDay: 'decimal', sellThrough: 'rate' },
    // At the pace of the range. Only stock that is counted runs out.
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}),
         sold AS (
           SELECT i.product_id, sum(i.quantity) AS units FROM ord JOIN order_items i ON i.order_id = ord.id
            WHERE ord.live AND i.product_id IS NOT NULL GROUP BY 1),
         stock AS (${STOCK_SQL})
    SELECT p.id AS "productId", p.name AS product, stock.available, sold.units, sold.units / CAST(:days AS numeric) AS "perDay",
           stock.available / (sold.units / CAST(:days AS numeric)) AS "daysLeft",
           sold.units * 100.0 / nullif(sold.units + stock.available, 0) AS "sellThrough"
      FROM sold JOIN stock ON stock.product_id = sold.product_id AND NOT stock.oversells
      JOIN products p ON p.id = sold.product_id AND p.workspace_id = :workspaceId AND p.status <> 'archived'
     ORDER BY 6, 4 DESC, 1 LIMIT ${LIMIT}`,
  },
  stock_over_time: {
    needs: FINANCIAL_REPORTS_VIEW,
    columns: { bucket: 'bucket', onHand: 'count', stockValue: 'money', withoutCost: 'count' },
    // What stood on the shelf as each point ended: today's stock less every
    // movement since. A variant's stock never changes without one. The value
    // is at today's cost; pieces with no cost entered are counted apart.
    sql: () => `
    WITH shelf AS (
           SELECT v.id, v.stock_on_hand AS units, v.cost_amount AS cost
             FROM product_variants v JOIN products p ON p.id = v.product_id AND p.status <> 'archived'
            WHERE v.workspace_id = :workspaceId),
         today AS (
           SELECT coalesce(sum(units), 0) AS units, coalesce(sum(units * cost), 0) AS value,
                  coalesce(sum(units) FILTER (WHERE cost IS NULL), 0) AS bare FROM shelf),
         moved AS (
           -- No bucket: after the range, so taken off every point of it.
           SELECT CASE WHEN m.created_at < :end THEN ${LOCAL('m.created_at')} END AS b, sum(m.quantity_delta) AS units,
                  sum(m.quantity_delta * shelf.cost) AS value, sum(m.quantity_delta) FILTER (WHERE shelf.cost IS NULL) AS bare
             FROM inventory_movements m JOIN shelf ON shelf.id = m.variant_id
            WHERE m.workspace_id = :workspaceId AND m.created_at >= :start AND m.quantity_delta <> 0 GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, today.units - coalesce(later.units, 0) AS "onHand", today.value - coalesce(later.value, 0) AS "stockValue",
           today.bare - coalesce(later.bare, 0) AS "withoutCost"
      FROM buckets CROSS JOIN today
      LEFT JOIN LATERAL (SELECT sum(units) AS units, sum(value) AS value, sum(bare) AS bare FROM moved
                          WHERE moved.b IS NULL OR moved.b > buckets.b) later ON TRUE
     ORDER BY buckets.b`,
  },
  stock_changes: {
    columns: { product: 'product', kind: 'word', changes: 'count', added: 'count', removed: 'count' },
    // What moved the shelf itself; an order holding a piece moves nothing until it leaves.
    sql: () => `
    SELECT p.id AS "productId", p.name AS product, m.type::text AS kind, count(*) AS changes,
           coalesce(sum(m.quantity_delta) FILTER (WHERE m.quantity_delta > 0), 0) AS added,
           coalesce(-sum(m.quantity_delta) FILTER (WHERE m.quantity_delta < 0), 0) AS removed
      FROM inventory_movements m
      JOIN product_variants v ON v.id = m.variant_id
      JOIN products p ON p.id = v.product_id
     WHERE m.workspace_id = :workspaceId AND m.created_at >= :start AND m.created_at < :end AND m.quantity_delta <> 0
     GROUP BY 1, 2, 3 ORDER BY 4 DESC, 2, 3 LIMIT ${LIMIT}`,
  },

  // ----------------------------------------------------------------- orders
  bought_together: {
    columns: { product: 'product', other: 'text', orders: 'count', share: 'rate' },
    // Each pair once, under the product with fewer orders. `share`: how many
    // of that product's orders held the other one as well.
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}),
         held AS (
           SELECT i.order_id, i.product_id, max(i.product_name_snapshot) AS name
             FROM ord JOIN order_items i ON i.order_id = ord.id
            WHERE ord.live AND i.product_id IS NOT NULL GROUP BY 1, 2),
         counted AS (SELECT held.*, count(*) OVER (PARTITION BY product_id) AS n FROM held)
    SELECT a.product_id AS "productId", max(a.name) AS product, max(b.name) AS other, count(*) AS orders,
           count(*) * 100.0 / max(a.n) AS share
      FROM counted a JOIN counted b ON b.order_id = a.order_id AND (a.n, a.product_id) < (b.n, b.product_id)
     GROUP BY a.product_id, b.product_id ORDER BY 4 DESC, 5 DESC, 2, 3 LIMIT ${LIMIT}`,
  },
  items_over_time: {
    columns: { bucket: 'bucket', units: 'count', orders: 'count', unitsPerOrder: 'decimal', returnedUnits: 'count' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}),
         o AS (
           SELECT ${LOCAL('ord.created_at')} AS b, count(*) FILTER (WHERE live) AS orders, sum(q.units) FILTER (WHERE live) AS units,
                  sum(q.units) FILTER (WHERE stage IN ${RETURNED}) AS returned
             FROM ord LEFT JOIN LATERAL (SELECT sum(i.quantity) AS units FROM order_items i WHERE i.order_id = ord.id) q ON TRUE
            GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(o.units, 0) AS units, coalesce(o.orders, 0) AS orders,
           o.units::numeric / nullif(o.orders, 0) AS "unitsPerOrder", coalesce(o.returned, 0) AS "returnedUnits"
      FROM buckets LEFT JOIN o ON o.b = buckets.b ORDER BY buckets.b`,
  },
  deliveries_over_time: {
    columns: { bucket: 'bucket', delivered: 'count', shipped: 'count' },
    // By the day it happened, whenever the order was placed.
    sql: () => `
    WITH s AS (
           SELECT s.shipped_at, s.delivered_at FROM shipments s JOIN orders o ON o.id = s.order_id AND NOT o.is_test
            WHERE s.workspace_id = :workspaceId AND s.status <> 'cancelled'
              AND ((s.shipped_at >= :start AND s.shipped_at < :end) OR (s.delivered_at >= :start AND s.delivered_at < :end))),
         gone AS (SELECT ${LOCAL('shipped_at')} AS b, count(*) AS n FROM s WHERE shipped_at >= :start AND shipped_at < :end GROUP BY 1),
         done AS (SELECT ${LOCAL('delivered_at')} AS b, count(*) AS n FROM s WHERE delivered_at >= :start AND delivered_at < :end GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, coalesce(gone.n, 0) AS shipped, coalesce(done.n, 0) AS delivered
      FROM buckets LEFT JOIN gone ON gone.b = buckets.b LEFT JOIN done ON done.b = buckets.b ORDER BY buckets.b`,
  },
  order_times_over_time: {
    columns: { bucket: 'bucket', toShip: 'hours', toConfirm: 'hours', toDeliver: 'hours' },
    // Medians: one parcel lost for a month moves nothing.
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS}),
         o AS (
           SELECT ${LOCAL('created_at')} AS b,
                  ${MEDIAN(HOURS('created_at', 'confirmed_at'), 'confirmed_at >= created_at')} AS c,
                  ${MEDIAN(HOURS('created_at', 'shipped_at'), 'shipped_at >= created_at')} AS s,
                  ${MEDIAN(HOURS('shipped_at', 'delivered_at'), 'delivered_at >= shipped_at')} AS d
             FROM ord WHERE live GROUP BY 1),
         buckets AS (${BUCKETS})
    SELECT ${BUCKET}, o.c AS "toConfirm", o.s AS "toShip", o.d AS "toDeliver"
      FROM buckets LEFT JOIN o ON o.b = buckets.b ORDER BY buckets.b`,
  },
  ship_time_by_hour: {
    columns: { hour: 'hour', toShip: 'hours', orders: 'count' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT extract(hour FROM created_at AT TIME ZONE :tz)::int AS hour, count(*) AS orders,
           ${MEDIAN(HOURS('created_at', 'shipped_at'), 'shipped_at >= created_at')} AS "toShip"
      FROM ord WHERE live GROUP BY 1 ORDER BY 1`,
  },
  carrier_speed: {
    columns: { carrier: 'provider', toDeliver: 'hours', slowest: 'hours', shipped: 'count', delivered: 'count', deliveryRate: 'rate' },
    // `slowest`: nine deliveries in ten took no longer than this.
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT carrier, count(*) AS shipped, count(*) FILTER (WHERE stage = 'delivered') AS delivered,
           count(*) FILTER (WHERE stage = 'delivered') * 100.0 / count(*) AS "deliveryRate",
           ${MEDIAN(HOURS('shipped_at', 'delivered_at'), 'delivered_at >= shipped_at')} AS "toDeliver",
           percentile_cont(0.9) WITHIN GROUP (ORDER BY ${HOURS('shipped_at', 'delivered_at')}) FILTER (WHERE delivered_at >= shipped_at) AS slowest
      FROM ord WHERE stage IN ${SHIPPED_STAGES} AND carrier IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1`,
  },
  risk_levels: {
    columns: { risk: 'word', orders: 'count', sales: 'money', cancelled: 'count', cancelRate: 'rate', returnRate: 'rate' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT coalesce(o.risk_level, 'unknown') AS risk, count(*) AS orders, sum(ord.total) AS sales,
           count(*) FILTER (WHERE NOT ord.live) AS cancelled, count(*) FILTER (WHERE NOT ord.live) * 100.0 / count(*) AS "cancelRate",
           count(*) FILTER (WHERE ord.stage IN ${RETURNED}) * 100.0
             / nullif(count(*) FILTER (WHERE ord.stage IN ${SHIPPED_STAGES}), 0) AS "returnRate"
      FROM ord JOIN orders o ON o.id = ord.id GROUP BY 1 ORDER BY 2 DESC, 1`,
  },
  cancel_reasons: {
    columns: { reason: 'text', orders: 'count', share: 'rate', lostSales: 'money' },
    sql: ({ ORDERS }) => `
    WITH ord AS (${ORDERS})
    SELECT nullif(trim(o.cancellation_reason), '') AS reason, count(*) AS orders,
           count(*) * 100.0 / sum(count(*)) OVER () AS share, sum(ord.total) AS "lostSales"
      FROM ord JOIN orders o ON o.id = ord.id WHERE NOT ord.live GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${LIMIT}`,
  },
  returned_products: {
    columns: { product: 'product', returnReason: 'word', units: 'count', requests: 'count', share: 'rate' },
    // The reason is kept as "code" or "code: the words typed" (returns/returnService.js). A refused return is none.
    sql: () => `
    WITH asked AS (
      SELECT r.id, split_part(r.reason, ':', 1) AS code, i.product_id, i.product_name_snapshot AS name,
             CAST(line->>'quantity' AS int) AS units
        FROM return_requests r
       CROSS JOIN LATERAL jsonb_array_elements(r.items) line
        JOIN order_items i ON i.id = CAST(line->>'orderItemId' AS uuid) AND i.order_id = r.order_id
       WHERE r.workspace_id = :workspaceId AND r.status <> 'rejected' AND r.created_at >= :start AND r.created_at < :end)
    SELECT product_id AS "productId", max(name) AS product, code AS "returnReason", sum(units) AS units, count(DISTINCT id) AS requests,
           sum(units) * 100.0 / sum(sum(units)) OVER (PARTITION BY product_id) AS share
      FROM asked GROUP BY product_id, code
     ORDER BY sum(sum(units)) OVER (PARTITION BY product_id) DESC, product_id, 4 DESC, code LIMIT ${LIMIT}`,
  },
};

const LIST_REPORTS = Object.keys(REPORTS);
const WHOLE = new Set(['count', 'money', 'hour']);
const FRACTION = new Set(['rate', 'decimal', 'hours', 'days']);

/** Postgres answers bigints and numerics as text; the page gets numbers, a fraction with one decimal. */
function clean(row, columns) {
  const out = { ...row };
  for (const [key, type] of Object.entries(columns)) {
    if (out[key] === undefined || out[key] === null) continue;
    if (WHOLE.has(type)) out[key] = toNumber(out[key]);
    else if (FRACTION.has(type)) out[key] = Math.round(Number(out[key]) * 10) / 10;
  }
  return out;
}

/** The permission a report asks for beside analytics.view, if any. */
const neededPermission = (name) => REPORTS[name].needs;

async function getListReport(workspaceId, name, query = {}) {
  const report = REPORTS[name];
  const ctx = await context(workspaceId, query);
  const sql = windowSql(workspaceId, ctx.window, ctx.tz);
  const unit = autoUnit(ctx.window);
  const days = Math.max(1, Math.ceil((ctx.window.end - ctx.window.start) / DAY_MS));
  const read = (whole) => sql.run(report.sql(sql), { unit, step: `1 ${unit}`, days, whole });
  const [found, whole] = await Promise.all([read(false), report.columns.bucket ? read(true) : null]);
  const rows = found.map((row) => clean(row, report.columns));
  return {
    name,
    // A balance is what it is today, whatever dates are picked.
    now: Boolean(report.now),
    range: { from: ctx.window.start, to: ctx.window.end, timeZone: ctx.tz },
    unit,
    currency: ctx.currency,
    columns: Object.entries(report.columns).map(([key, type]) => ({ key, type })),
    rows: report.finish ? report.finish(rows) : rows,
    totals: whole ? { ...clean(whole[0], report.columns), bucket: undefined } : null,
    limit: LIMIT,
  };
}

module.exports = { LIST_REPORTS, neededPermission, getListReport };
