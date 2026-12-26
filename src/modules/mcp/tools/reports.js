'use strict';

const Joi = require('joi');
const db = require('../../../db/models');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { ValidationError } = require('../../../core/errors/AppError');
const { zonedMidnight, zonedParts } = require('../../../core/utils/zonedMonth');
const overview = require('../../analytics/overviewService');
const reports = require('../../analytics/reportsService');
const orders = require('../../orders/orderService');
const { STAGES } = require('../../orders/orderStage');
const { major, day } = require('./shared');

/**
 * The assistant's reading of the numbers: the dashboard's own reports, all
 * aggregated in Postgres. An assistant asks the same thing twice in a minute
 * as it thinks, so what was read is kept a minute for the store.
 */

const TTL_MS = 60 * 1000;
const MAX_KEPT = 500;
const DEFAULT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const kept = new Map(); // key → { read: Promise, until }

function keep(key, read) {
  const hit = kept.get(key);
  if (hit && hit.until > Date.now()) return hit.read;
  if (kept.size >= MAX_KEPT) kept.clear();
  // The promise itself, so ten questions at once are one read.
  const reading = read().catch((err) => {
    kept.delete(key);
    throw err;
  });
  kept.set(key, { read: reading, until: Date.now() + TTL_MS });
  return reading;
}

const range = {
  from: day().description('First day, YYYY-MM-DD in the store\'s time zone. Leave both out for the last 30 days'),
  to: day().description('Last day, included'),
};

/** The days asked for, as instants: midnight to midnight where the store is. */
async function windowOf(workspaceId, { from, to }) {
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['timezone'] });
  const tz = (workspace && workspace.timezone) || 'UTC';
  const today = zonedParts(new Date(), tz);
  const at = (text, plus, field) => {
    const [y, m, d] = text.split('-').map(Number);
    const real = new Date(Date.UTC(y, m - 1, d));
    if (real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) throw new ValidationError([{ field, message: 'Not a day of the calendar' }]);
    return zonedMidnight(y, m - 1, d + plus, tz);
  };
  const end = to ? at(to, 1, 'to') : zonedMidnight(today.year, today.month - 1, today.day + 1, tz);
  const start = from ? at(from, 0, 'from') : new Date(end.getTime() - DEFAULT_DAYS * DAY_MS);
  if (start >= end) throw new ValidationError([{ field: 'from', message: '"from" must not be after "to"' }]);
  return { from: start, to: end };
}

/** A report for those days, kept a minute. */
async function reportOf(name, workspaceId, args, load) {
  const window = await windowOf(workspaceId, args);
  return keep([workspaceId, name, window.from.getTime(), window.to.getTime(), args.limit || ''].join(':'), () => load(window));
}

async function salesSummary({ workspaceId, args }) {
  return reportOf('summary', workspaceId, args, async (window) => {
    const o = await overview.getOverview(workspaceId, { ...window, compare: 'previous' });
    const metrics = {};
    for (const [key, m] of Object.entries(o.metrics)) {
      metrics[key] = o.moneyMetrics.includes(key) ? { value: major(m.value), previous: major(m.previous) } : m;
    }
    const sold = (rows) => rows.map(({ sales, ...row }) => ({ ...row, sales: major(sales) }));
    return {
      range: o.range,
      comparedWith: o.previousRange,
      currency: o.currency,
      metrics,
      funnel: o.funnel,
      topProducts: sold(o.topProducts).map(({ imageUrl: _imageUrl, ...p }) => p),
      topSources: sold(o.topSources),
      topGovernorates: sold(o.topGovernorates),
      perDay: o.series.map((d) => ({ date: d.date, orders: d.orders, visits: d.visits, sales: major(d.sales), netSales: major(d.netSales) })),
    };
  });
}

async function productReport({ workspaceId, args }) {
  return reportOf('products', workspaceId, args, async (window) => {
    const r = await reports.getProductsReport(workspaceId, { ...window, limit: args.limit });
    return {
      range: r.range,
      currency: r.currency,
      products: r.products.map(({ sales, margin: _margin, ...p }) => ({ ...p, sales: major(sales) })),
    };
  });
}

async function deliveryReport({ workspaceId, args }) {
  return reportOf('delivery', workspaceId, args, async (window) => {
    const r = await reports.getDeliveryReport(workspaceId, window);
    // The rows' money is named `…sales` or `…Amount`; everything else is a count or a rate.
    const row = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' && /(sales|amount|value|revenue)$/i.test(k) ? major(v) : v]));
    return { ...r, totals: row(r.totals), stages: r.stages.map(row), governorates: r.governorates.map(row), carriers: r.carriers.map(row) };
  });
}

/** Orders without who placed them: no name, phone, address or note leaves for an assistant. */
async function listOrders({ workspaceId, args }) {
  const window = args.from || args.to ? await windowOf(workspaceId, args) : null;
  const { orders: rows, nextCursor } = await orders.listOrders(workspaceId, {
    limit: args.limit,
    cursor: args.cursor,
    ...(args.stage ? { stage: args.stage } : {}),
    // The list takes the store's whole days and counts the last one in (orderService.applySearchAndDates).
    ...(window ? { from: window.from, to: new Date(window.to.getTime() - 1) } : {}),
  });
  return {
    orders: rows.map((o) => ({
      orderNumber: o.orderNumber,
      stage: o.stage,
      placedAt: o.createdAt,
      paymentMethod: o.paymentMethod,
      governorate: (o.shippingAddressSnapshot && (o.shippingAddressSnapshot.governorate || o.shippingAddressSnapshot.city)) || null,
      currency: o.currency,
      total: major(o.totalAmount),
      items: (o.items || []).map((i) => ({ name: i.productNameSnapshot, options: i.variantOptionsSnapshot || null, quantity: i.quantity, total: major(i.lineTotalAmount) })),
    })),
    nextCursor,
  };
}

const REPORT = { scope: 'analytics:read', permission: PERMISSIONS.ANALYTICS_VIEW, readOnly: true };

module.exports = [
  {
    ...REPORT,
    name: 'get_sales_summary',
    title: 'Read the store\'s numbers',
    description: 'Total sales (every order placed, cancelled ones included), net sales (less cancelled orders, returned orders and refunds), orders, visits, conversion, average order, confirmation and delivery rates and net profit for a period, each beside the period before it; with the days, the funnel and the top products, sources and governorates.',
    input: Joi.object(range),
    run: salesSummary,
  },
  {
    ...REPORT,
    name: 'get_product_report',
    title: 'Read the products\' numbers',
    description: 'For each product in a period: views, add to carts, orders, units and sales, and its conversion, delivery and return rates. Best sellers first.',
    input: Joi.object({ ...range, limit: Joi.number().integer().min(1).max(100).default(30) }),
    run: productReport,
  },
  {
    ...REPORT,
    name: 'get_delivery_report',
    title: 'Read the delivery numbers',
    description: 'Confirmation, delivery and return rates for a period, by governorate and by courier, and how long confirming and delivering take.',
    input: Joi.object(range),
    run: deliveryReport,
  },
  {
    name: 'list_orders',
    title: 'List orders',
    description: 'The store\'s orders, newest first: number, stage, items, total and governorate. Customers\' names, phones and addresses are never included: the dashboard has them.',
    scope: 'orders:read',
    permission: PERMISSIONS.ORDERS_VIEW,
    readOnly: true,
    input: Joi.object({
      ...range,
      from: day().description('Orders placed from this day'),
      stage: Joi.string().valid(...STAGES),
      limit: Joi.number().integer().min(1).max(50).default(20),
      cursor: Joi.string().uuid().description('nextCursor of the page before'),
    }),
    run: listOrders,
  },
];
module.exports.forget = () => kept.clear();
