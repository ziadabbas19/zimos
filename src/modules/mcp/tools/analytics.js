'use strict';

const Joi = require('joi');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { AuthorizationError, NotFoundError } = require('../../../core/errors/AppError');
const { storeFeatureOn } = require('../../../core/middleware/storeFeatures');
const reports = require('../../analytics/reportsService');
const board = require('../../analytics/board/boardReport');
const { DIMENSIONS } = require('../../analytics/board/dimensions');
const { LIST_REPORTS, columnsOf, neededPermission, getListReport } = require('../../analytics/board/listReports');
const attribution = require('../../analytics/attributionService');
const funnels = require('../../analytics/funnelAnalyticsService');
const live = require('../../analytics/realtimeStream');
const web = require('../../analytics/webAnalyticsService');
const pnl = require('../../profit/pnlService');
const { major, moneyIn, uuid } = require('./shared');
const { keep, range, reportOf } = require('./period');

/**
 * The rest of the Analytics page for the assistant: breakdowns, the list of
 * reports, customer numbers, ads, funnels, live visitors and profit. Every
 * figure means what it means in reportsService.
 */

const LIVE_TTL_MS = 10 * 1000;
const boardOn = () => storeFeatureOn('analytics_board');

const SPLIT_MONEY = ['sales', 'netSales', 'grossSales', 'discounts', 'deliveredSales', 'averageOrderValue'];

async function salesBreakdown({ workspaceId, args }) {
  return reportOf(`by:${args.by}`, workspaceId, args, async (window) => {
    const r = await board.getExploreReport(workspaceId, { ...window, by: args.by, limit: args.limit, compare: 'previous' });
    return {
      range: r.range,
      comparedWith: r.previousRange,
      currency: r.currency,
      by: r.by,
      rows: r.rows.map(({ previous, ...row }) => ({ ...moneyIn(row, SPLIT_MONEY), previous: previous && moneyIn(previous, SPLIT_MONEY) })),
    };
  });
}

// Reports that name customers are never offered, whatever the connection may read.
const REPORT_NAMES = LIST_REPORTS.filter((name) => !Object.values(columnsOf(name)).includes('customer'));
const mayRead = (req, name) => {
  const needs = neededPermission(name);
  return !needs || req.tenant.hasPermission(needs);
};

async function listReports({ req }) {
  return { reports: REPORT_NAMES.filter((name) => mayRead(req, name)).map((name) => ({ name, columns: Object.keys(columnsOf(name)) })) };
}

async function readReport({ workspaceId, args, req }) {
  const { name, limit } = args;
  if (!REPORT_NAMES.includes(name)) throw new NotFoundError('Report');
  if (!mayRead(req, name)) throw new AuthorizationError('This connection may not read this report');
  return reportOf(`report:${name}`, workspaceId, args, async (window) => {
    const r = await getListReport(workspaceId, name, window);
    const money = r.columns.filter((c) => c.type === 'money').map((c) => c.key);
    return {
      name,
      range: r.range,
      ...(r.now ? { asOf: 'today, whatever the dates' } : {}),
      currency: r.currency,
      columns: r.columns,
      rows: r.rows.slice(0, limit).map((row) => moneyIn(row, money)),
      moreRows: Math.max(0, r.rows.length - limit),
      ...(r.totals ? { totals: moneyIn(r.totals, money) } : {}),
    };
  });
}

/** New and returning customers, and what a customer is worth. The report's list of top customers is left out. */
async function customerReport({ workspaceId, args }) {
  return reportOf('customers', workspaceId, args, async (window) => {
    const r = await reports.getCustomersReport(workspaceId, window);
    return {
      range: r.range,
      currency: r.currency,
      period: moneyIn(r.window, ['newSales', 'returningSales']),
      lifetime: moneyIn(r.lifetime, ['averageLifetimeValue']),
      cohorts: r.cohorts,
    };
  });
}

const AD_MONEY = ['sales', 'deliveredSales', 'averageOrderValue', 'spend', 'costPerDelivered'];

async function adsReport({ workspaceId, args }) {
  const { groupBy, touch, limit } = args;
  return reportOf(`ads:${groupBy}:${touch}`, workspaceId, args, async (window) => {
    const r = await attribution.getAttribution(workspaceId, { ...window, groupBy, touch });
    return {
      range: r.range,
      currency: r.currency,
      groupBy: r.groupBy,
      touch: r.touch,
      totals: moneyIn(r.totals, AD_MONEY),
      // An empty key is an order taken by hand or a visit without a campaign.
      rows: r.rows.slice(0, limit).map((row) => ({ ...moneyIn(row, AD_MONEY), key: row.key || 'none' })),
      moreRows: Math.max(0, r.rows.length - limit),
    };
  });
}

const FUNNEL_MONEY = ['revenue', 'upsellRevenue', 'epc'];

async function funnelReport({ workspaceId, args }) {
  if (!args.funnelId) {
    return reportOf('funnels', workspaceId, args, async (window) => {
      const { funnels: rows, totals, ...r } = await funnels.getFunnelsOverview(workspaceId, window);
      return { ...r, totals: moneyIn(totals, FUNNEL_MONEY), funnels: rows.map(({ id, ...f }) => ({ funnelId: id, ...moneyIn(f, FUNNEL_MONEY) })) };
    });
  }
  return reportOf(`funnel:${args.funnelId}`, workspaceId, args, async (window) => {
    const { sources, series, ...r } = await funnels.getFunnelDetail(workspaceId, args.funnelId, window);
    return { ...moneyIn(r, FUNNEL_MONEY), sources: sources.map((s) => moneyIn(s, FUNNEL_MONEY)), perDay: series.map((d) => moneyIn(d, FUNNEL_MONEY)) };
  });
}

/** The dashboard's insights: a key, whether it is good news, and the figures behind it. */
async function getInsights({ workspaceId, args }) {
  return reportOf('insights', workspaceId, args, async (window) => {
    const { insights, ...r } = await reports.getInsights(workspaceId, window);
    return { ...r, insights: insights.map(({ params, ...i }) => ({ ...i, figures: moneyIn(params, ['value', 'previous', 'sales']) })) };
  });
}

async function liveVisitors({ workspaceId }) {
  const read = async () => {
    const [now, { live: today }] = await Promise.all([web.activeVisitors(workspaceId), live.snapshot(workspaceId)]);
    return {
      visitorsNow: now.activeVisitors,
      from: now.places,
      currency: today.currency,
      today: moneyIn(today.today, ['sales']),
      checkingOut: today.checkingOut.map((c) => ({ subtotal: major(c.subtotalAmount), currency: c.currency, items: c.items, governorate: c.governorate, lastSeenAt: c.lastActivityAt })),
    };
  };
  return keep(`${workspaceId}:live`, read, LIVE_TTL_MS);
}

const PROFIT_MONEY = ['revenue', 'costOfGoods', 'shipping', 'returnShipping', 'fees', 'adSpend', 'zimosFees', 'netProfit'];
const statement = (s) => ({ ...moneyIn(s, ['maxCpa', 'costPerOrder']), actual: moneyIn(s.actual, PROFIT_MONEY), projected: moneyIn(s.projected, PROFIT_MONEY) });

async function getProfit({ workspaceId, args }) {
  const { groupBy, limit } = args;
  return reportOf(`profit:${groupBy}`, workspaceId, args, async (window) => {
    const r = await pnl.getPnl(workspaceId, { ...window, groupBy });
    return {
      range: r.range,
      currency: r.currency,
      groupBy: r.groupBy,
      projectionDeliveryRate: r.projectionDeliveryRate,
      costCoverage: r.costCoverage,
      totals: statement(r.totals),
      rows: r.rows.slice(0, limit).map(statement),
      moreRows: Math.max(0, r.rows.length - limit),
    };
  });
}

const READ = { scope: 'analytics:read', permission: PERMISSIONS.ANALYTICS_VIEW, readOnly: true };
const rows = (most, usual) => Joi.number().integer().min(1).max(most).default(usual);

module.exports = [
  {
    ...READ,
    name: 'get_sales_breakdown',
    title: 'Break down the sales',
    description: 'Sales and orders for a period, broken down by one thing, each row with the period before it. device, location, landing, referrer, source and social break down visits and the orders they led to. product, governorate, channel, payment, carrier and stage break down all orders, with sales, delivery and return rates.',
    on: boardOn,
    input: Joi.object({ ...range, by: Joi.string().valid(...DIMENSIONS).required(), limit: rows(100, 20) }),
    run: salesBreakdown,
  },
  {
    ...READ,
    name: 'list_reports',
    title: 'List the reports',
    description: 'The names and columns of the ready-made reports that get_report reads: visits, checkout and conversion over time, searches, page speed, sales by city, weekday, variant or coupon, products bought together, days of stock left, courier speed, and why orders are cancelled or returned. Look here when no other tool answers the question.',
    on: boardOn,
    input: Joi.object({}),
    run: listReports,
  },
  {
    ...READ,
    name: 'get_report',
    title: 'Read a report',
    description: 'One ready-made report for a period, by its name from list_reports. Reports over time also give the whole period in totals.',
    on: boardOn,
    input: Joi.object({ name: Joi.string().trim().max(60).required(), ...range, limit: rows(200, 60) }),
    run: readReport,
  },
  {
    ...READ,
    name: 'get_customer_report',
    title: 'Read the customers\' numbers',
    description: 'For a period: new and returning customers and what each group bought. Over all time: how many order again, how long they take, what a customer is worth, and how many of each month\'s customers come back. No customer is named.',
    input: Joi.object(range),
    run: customerReport,
  },
  {
    ...READ,
    name: 'get_ads_report',
    title: 'Read the ads\' numbers',
    description: 'What each source, medium, campaign or ad brought in a period: visitors, orders, sales and delivered sales. Where ad spend is recorded, also the spend, delivered sales per unit spent, and the cost of a delivered order.',
    input: Joi.object({
      ...range,
      groupBy: Joi.string().valid(...attribution.DIMENSIONS).default('campaign'),
      touch: Joi.string().valid('last', 'first').default('last').description('Which of the shopper\'s visits the sale goes to'),
      limit: rows(100, 30),
    }),
    run: adsReport,
  },
  {
    ...READ,
    name: 'get_funnel_report',
    title: 'Read the funnels\' numbers',
    description: 'Every sales funnel in a period: visits, orders, conversion, revenue and upsells. With a funnelId, one funnel in detail: how many reached and left each step, its sources, and its numbers per day.',
    input: Joi.object({ ...range, funnelId: uuid() }),
    run: funnelReport,
  },
  {
    ...READ,
    name: 'get_insights',
    title: 'Read what stands out',
    description: 'What stands out in a period\'s numbers: sales or conversion up or down, where shoppers leave, weak and strong governorates, couriers with different delivery rates, products that are returned often or do not sell. Start here when asked how the store is doing.',
    input: Joi.object(range),
    run: getInsights,
  },
  {
    ...READ,
    name: 'get_live_visitors',
    title: 'See who is on the store now',
    description: 'How many visitors are on the store now and from where, the carts at checkout, and today\'s visitors, orders and sales so far.',
    input: Joi.object({}),
    run: liveVisitors,
  },
  {
    name: 'get_profit',
    title: 'Read the costs and profit',
    description: 'Profit for a period by day, product or campaign. actual counts finished orders, delivered or returned: revenue less goods, shipping, returns, fees and ads. projected adds the open orders, weighted by the store\'s delivery rate. maxCpa is the most an order can cost in ads before it loses money. costCoverage is the share of units sold with a known cost: mention it when it is low.',
    scope: 'profit:read',
    permission: PERMISSIONS.FINANCIAL_REPORTS_VIEW,
    readOnly: true,
    input: Joi.object({ ...range, groupBy: Joi.string().valid(...pnl.GROUPS).default('product'), limit: rows(100, 31) }),
    run: getProfit,
  },
];
