'use strict';

const Joi = require('joi');
const db = require('../../db/models');
const { PERMISSIONS: P } = require('../../core/security/permissions');
const { NotFoundError } = require('../../core/errors/AppError');
const orders = require('../orders/orderService');
const { major } = require('../mcp/tools/shared');
const { TOOLS } = require('../mcp/mcpTools');

/**
 * What the dashboard's assistant can look up. The reading half of the tools a
 * connected assistant has (modules/mcp/tools), and beside them what only the
 * dashboard shows: one order, the shipping prices, coupons, funnels, ways to
 * pay, and the plan with its balance.
 *
 * It only reads. Each tool asks for the permission its own page asks for, so
 * the assistant tells a member nothing their pages would not. Customers'
 * names, phones and addresses are never in an answer: they would leave for
 * the model's provider.
 */

/** The order with this number, whichever way it was typed: "#1024", "1024", "ZM-1024". */
async function findOrder({ workspaceId, args }) {
  const asked = args.orderNumber.replace(/^#/, '').trim();
  const { orders: found } = await orders.listOrders(workspaceId, { q: asked, limit: 10 });
  const same = (o) => o.orderNumber.toLowerCase() === asked.toLowerCase();
  const near = found.filter((o) => o.orderNumber.toLowerCase().includes(asked.toLowerCase()));
  const hit = near.find(same) || (near.length === 1 ? near[0] : null);
  if (!hit) {
    if (near.length > 1) return { several: near.map((o) => o.orderNumber) };
    throw new NotFoundError('Order');
  }
  const o = await orders.getOrder(workspaceId, hit.id);
  return {
    orderId: o.id,
    orderNumber: o.orderNumber,
    stage: o.stage,
    mayMoveTo: o.nextStages,
    placedAt: o.createdAt,
    currency: o.currency,
    subtotal: major(o.subtotalAmount),
    discount: major(o.discountAmount),
    shipping: major(o.shippingAmount),
    total: major(o.totalAmount),
    paymentMethod: o.paymentMethod,
    confirmationState: o.confirmationState,
    financialState: o.financialState,
    fulfillmentState: o.fulfillmentState,
    items: (o.items || []).map((i) => ({ name: i.productNameSnapshot, options: i.variantOptionsSnapshot || null, quantity: i.quantity, total: major(i.lineTotalAmount) })),
    payments: (o.payments || []).map((p) => ({ provider: p.provider, status: p.status, amount: major(p.amount), at: p.createdAt })),
    refunds: (o.refunds || []).map((r) => ({ status: r.status, amount: major(r.amount), at: r.createdAt })),
    shipments: (o.shipments || []).map((s) => ({ courier: s.carrierCode, waybill: s.waybillNumber, status: s.status, shippedAt: s.shippedAt, deliveredAt: s.deliveredAt })),
  };
}

async function countOrders({ workspaceId }) {
  const { stages, total, risk } = await orders.orderPipeline(workspaceId, {});
  return { total, stages, risk };
}

async function getShipping({ workspaceId }) {
  const { settings, governorates, carriers } = await require('../shipping/shippingSettingsService').getSettings(workspaceId);
  const zones = await require('../shipping/shippingService').listZones(workspaceId);
  const nameOf = new Map(governorates.map((g) => [g.code, `${g.ar} (${g.en})`]));
  return {
    pricingMode: settings.pricingMode,
    defaultPrice: major(settings.defaultRateAmount),
    freeShippingFrom: major(settings.freeShippingThresholdAmount),
    governoratePrices: Object.entries(settings.governorateRates).map(([code, amount]) => ({ governorate: nameOf.get(code) || code, price: major(amount) })),
    // Empty: the store delivers everywhere.
    deliversOnlyTo: settings.servedGovernorates.map((code) => nameOf.get(code) || code),
    zones: zones.map((z) => ({ name: z.name, active: z.isActive, regions: z.regions, rates: (z.rates || []).filter((r) => r.isActive).map((r) => r.name) })),
    defaultCourier: settings.defaultCarrierCode,
    couriers: carriers,
  };
}

async function listDiscounts({ workspaceId }) {
  const rows = await require('../discounts/discountAdminService').listDiscounts(workspaceId);
  const now = new Date();
  return {
    total: rows.length,
    discounts: rows
      .filter((d) => d.status !== 'archived')
      .slice(0, 50)
      .map((d) => ({
        code: d.code,
        type: d.type,
        // Stored in hundredths either way: 1000 is 10% or 10.00 of money.
        value: major(d.value),
        status: d.endsAt && d.endsAt < now ? 'ended' : d.startsAt && d.startsAt > now ? 'not started' : d.status,
        minimumOrder: major(d.minimumSubtotal),
        startsAt: d.startsAt,
        endsAt: d.endsAt,
        used: d.usageCount,
        usageLimit: d.usageLimit,
      })),
  };
}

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
    name: 'find_order',
    description: 'One order by its number: its stage, items, amounts, payments, refunds and shipments, and the stages it may move to. Its orderId makes the link /orders/<orderId>.',
    permission: P.ORDERS_VIEW,
    input: Joi.object({ orderNumber: Joi.string().trim().min(1).max(60).required() }),
    run: findOrder,
  },
  {
    name: 'count_orders',
    description: 'How many orders sit in each stage right now, over all time: what waits for confirmation, what is ready to ship, what is with the courier.',
    permission: P.ORDERS_VIEW,
    input: none,
    run: countOrders,
  },
  {
    name: 'get_shipping',
    description: 'The store\'s shipping: its price for each governorate, free shipping, where it delivers, and which couriers are connected.',
    permission: P.SHIPPING_MANAGE,
    input: none,
    run: getShipping,
  },
  {
    name: 'list_discounts',
    description: 'The store\'s discount codes: value (percent for a percentage, money for a fixed one), whether each works now, its dates, and how often it was used.',
    permission: P.DISCOUNTS_MANAGE,
    input: none,
    run: listDiscounts,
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

const toolsFor = (tenant) => ALL.filter((tool) => !tool.permission || tenant.hasPermission(tool.permission));

module.exports = { ALL, toolsFor, describe: (tool) => described.get(tool.name) };
