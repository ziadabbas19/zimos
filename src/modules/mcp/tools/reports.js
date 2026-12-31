'use strict';

const Joi = require('joi');
const { PERMISSIONS } = require('../../../core/security/permissions');
const overview = require('../../analytics/overviewService');
const reports = require('../../analytics/reportsService');
const { major, moneyIn } = require('./shared');
const { range, reportOf, forget } = require('./period');

/** The assistant's reading of the numbers: the dashboard's own reports, all aggregated in Postgres. */

/** Profit and costs have a scope of their own, profit:read. */
const seesProfit = (req) => req.tenant.hasPermission(PERMISSIONS.FINANCIAL_REPORTS_VIEW);

async function salesSummary({ workspaceId, args, req }) {
  const summary = await reportOf('summary', workspaceId, args, async (window) => {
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
  if (seesProfit(req)) return summary;
  const { netProfit: _netProfit, ...metrics } = summary.metrics;
  return { ...summary, metrics };
}

async function productReport({ workspaceId, args, req }) {
  const report = await reportOf('products', workspaceId, args, async (window) => {
    const r = await reports.getProductsReport(workspaceId, { ...window, limit: args.limit });
    return {
      range: r.range,
      currency: r.currency,
      products: r.products.map((p) => moneyIn(p, ['sales', 'margin'])),
    };
  });
  return seesProfit(req) ? report : { ...report, products: report.products.map(({ margin: _margin, ...p }) => p) };
}

async function deliveryReport({ workspaceId, args }) {
  return reportOf('delivery', workspaceId, args, async (window) => {
    const r = await reports.getDeliveryReport(workspaceId, window);
    // The rows' money is named `…sales` or `…Amount`; everything else is a count or a rate.
    const row = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' && /(sales|amount|value|revenue)$/i.test(k) ? major(v) : v]));
    return { ...r, totals: row(r.totals), stages: r.stages.map(row), governorates: r.governorates.map(row), carriers: r.carriers.map(row) };
  });
}

const REPORT = { scope: 'analytics:read', permission: PERMISSIONS.ANALYTICS_VIEW, readOnly: true };

module.exports = [
  {
    ...REPORT,
    name: 'get_sales_summary',
    title: 'Read the store\'s numbers',
    description: 'Total sales (every order placed, cancelled ones included), net sales (less cancelled orders, returned orders and refunds), orders, visits, conversion, average order, confirmation and delivery rates for a period, each beside the period before it; with the days, the funnel and the top products, sources and governorates. Net profit too, when the connection may read costs and profit.',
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
];
module.exports.forget = forget;
