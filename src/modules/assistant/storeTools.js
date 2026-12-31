'use strict';

const Joi = require('joi');
const db = require('../../db/models');
const { PERMISSIONS: P } = require('../../core/security/permissions');
const { major } = require('../mcp/tools/shared');
const { TOOLS, isOn } = require('../mcp/mcpTools');

/**
 * What the dashboard's assistant can look up. The reading half of the tools a
 * connected assistant has (modules/mcp/tools), and beside them what only the
 * dashboard shows: how far its setup is, funnels, ways to pay, and the plan
 * with its balance.
 *
 * It only reads. Each tool asks for the permission its own page asks for, so
 * the assistant tells a member nothing their pages would not. Customers'
 * names, phones and addresses are never in an answer: they would leave for
 * the model's provider.
 */

async function listFunnels({ workspaceId }) {
  const rows = await db.Funnel.findAll({ where: { workspaceId }, attributes: ['id', 'name', 'subdomain', 'status', 'createdAt'], order: [['createdAt', 'DESC']], limit: 50 });
  return { funnels: rows.map((f) => ({ funnelId: f.id, name: f.name, link: f.subdomain, status: f.status, createdAt: f.createdAt })) };
}

async function getPaymentMethods({ workspaceId }) {
  const { methods } = await require('../payments/paymentMethodsService').listForDashboard(workspaceId);
  return { methods: methods.map(({ id, enabled, available }) => ({ id, enabled, available })) };
}

async function getPlan({ workspaceId }) {
  const billing = await require('../billing/billingService').getWorkspaceBilling(workspaceId);
  const wallet = await require('../billing/walletService').summary(workspaceId);
  const { plan, ...subscription } = billing.subscription;
  return {
    subscription,
    plan: plan && { ...plan, monthlyPrice: major(plan.monthlyPrice), yearlyPrice: major(plan.yearlyPrice) },
    limits: billing.limits,
    balance: wallet.enabled && {
      currency: wallet.currency,
      balance: major(wallet.balance),
      feePerOrder: major(wallet.fee),
      ordersLeft: wallet.ordersLeft,
      freeOrdersLeft: wallet.freeOrdersLeft,
      state: wallet.phase,
      thisMonth: { orders: wallet.month.orders, fees: major(wallet.month.fees) },
    },
  };
}

const none = Joi.object({});

const OWN = [
  {
    name: 'get_setup_status',
    description: 'What this store has finished setting up and what is missing before it can sell: a product, a published website, a way to pay, shipping, and whether it has had an order; and, optional, its domain and ad pixel.',
    input: none,
    run: ({ workspaceId }) => require('../dashboard/setupGuideService').setupGuide(workspaceId),
  },
  {
    name: 'list_funnels',
    description: 'The store\'s sales funnels and whether each is published. Its funnelId makes the link /funnels/<funnelId>.',
    permission: P.FUNNELS_MANAGE,
    input: none,
    run: listFunnels,
  },
  {
    name: 'get_payment_methods',
    description: 'The ways to pay the store can offer at checkout, and which are on.',
    permission: P.WORKSPACE_MANAGE,
    input: none,
    run: getPaymentMethods,
  },
  {
    name: 'get_plan',
    description: 'The store\'s Zimos plan: its price, renewal or trial dates and limits; and the prepaid balance with the fee per order and how many orders it still covers.',
    permission: P.BILLING_MANAGE,
    input: none,
    run: getPlan,
  },
];

// The page tools answer about the editor's own block settings: of no use to someone asking a question.
const NOT_HERE = new Set(['list_block_types']);
const ALL = [...TOOLS.filter((tool) => tool.readOnly && !NOT_HERE.has(tool.name)), ...OWN];

const described = new Map(
  ALL.map((tool) => [tool.name, { name: tool.name, description: tool.description, input_schema: tool.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) }])
);

const toolsFor = (tenant) => ALL.filter((tool) => isOn(tool) && (!tool.permission || tenant.hasPermission(tool.permission)));

module.exports = { ALL, toolsFor, describe: (tool) => described.get(tool.name) };
