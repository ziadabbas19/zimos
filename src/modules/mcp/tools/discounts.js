'use strict';

const Joi = require('joi');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { NotFoundError } = require('../../../core/errors/AppError');
const admin = require('../../discounts/discountAdminService');
const discountSchemas = require('../../discounts/discountValidation');
const { major, minor, price, uuid, day, checked } = require('./shared');

/** Discount codes for the assistant, with the common rules. The others are set in the dashboard. */

const discountOut = (d, now = new Date()) => ({
  discountId: d.id,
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
});

async function listDiscounts({ workspaceId }) {
  const rows = await admin.listDiscounts(workspaceId);
  return {
    total: rows.length,
    discounts: rows
      .filter((d) => d.status !== 'archived')
      .slice(0, 50)
      .map((d) => discountOut(d)),
  };
}

async function createDiscount({ workspaceId, args, req }) {
  const { code, type, value, minimumOrder, startsAt, endsAt, usageLimit, perCustomerLimit, active } = args;
  const body = checked(discountSchemas.create.body, {
    code,
    type,
    ...(type === 'free_shipping' ? {} : { value: minor(value) }),
    minimumSubtotal: minor(minimumOrder),
    startsAt,
    endsAt,
    usageLimit,
    perCustomerLimit,
    status: active ? 'active' : 'disabled',
  });
  return { discount: discountOut(await admin.createDiscount(workspaceId, body, req)) };
}

async function setDiscountActive({ workspaceId, args, req }) {
  // Deleting a code archives it, and a deleted code is not turned on again from here.
  if ((await admin.getDiscount(workspaceId, args.discountId)).status === 'archived') throw new NotFoundError('Discount');
  return { discount: discountOut(await admin.setDiscountStatus(workspaceId, args.discountId, args.active ? 'active' : 'disabled', req)) };
}

const WRITE = { scope: 'discounts:write', permission: PERMISSIONS.DISCOUNTS_MANAGE };

module.exports = [
  {
    name: 'list_discounts',
    title: 'List discounts',
    description: 'The store\'s discount codes: value (percent for a percentage, money for a fixed one), whether each works now, its dates, and how often it was used.',
    scope: 'discounts:read',
    permission: PERMISSIONS.DISCOUNTS_MANAGE,
    readOnly: true,
    input: Joi.object({}),
    run: listDiscounts,
  },
  {
    ...WRITE,
    name: 'create_discount',
    title: 'Add a discount code',
    description: 'Adds a discount code. It is saved switched off unless active is true. Before turning it on, tell the merchant its value, minimum and dates and wait for a yes.',
    input: Joi.object({
      code: Joi.string().trim().min(2).max(100).uppercase().required(),
      type: Joi.string().valid('percentage', 'fixed', 'free_shipping').required(),
      value: Joi.when('type', {
        switch: [
          { is: 'percentage', then: Joi.number().greater(0).max(100).precision(2).required() },
          { is: 'fixed', then: price().greater(0).required() },
        ],
        otherwise: Joi.forbidden(),
      }).description('10 is 10% for a percentage, and 10 of the store\'s currency for a fixed one. Not for free shipping'),
      minimumOrder: price().description('The order\'s subtotal it takes'),
      startsAt: day().description('First day it works, in the store\'s time zone'),
      endsAt: day().description('Last day it works, included'),
      usageLimit: Joi.number().integer().min(1).max(1000000).description('How many times it works in all'),
      perCustomerLimit: Joi.number().integer().min(1).max(1000),
      active: Joi.boolean().default(false),
    }),
    run: createDiscount,
  },
  {
    ...WRITE,
    name: 'set_discount_active',
    title: 'Turn a discount code on or off',
    description: 'Turns a discount code on or off. Shoppers can use it as soon as it is on. Its rules and history are kept.',
    input: Joi.object({ discountId: uuid().required(), active: Joi.boolean().required() }),
    run: setDiscountActive,
  },
];
