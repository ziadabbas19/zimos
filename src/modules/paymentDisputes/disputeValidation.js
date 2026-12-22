'use strict';

const Joi = require('joi');
const { REASONS, STATUSES } = require('./disputeService');

const uuid = Joi.string().uuid();
const wsParam = Joi.object({ workspaceId: uuid.required() });
const disputeParam = Joi.object({ workspaceId: uuid.required(), disputeId: uuid.required() });

// The gateway's deadline is a day, as its dashboard shows it.
const respondBy = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': '"respondBy" must be a date (YYYY-MM-DD)' })
  .allow(null, '');
const note = Joi.string().trim().max(2000).allow('', null);

module.exports = {
  list: {
    params: wsParam,
    query: Joi.object({
      status: Joi.string().valid('open', ...STATUSES),
      from: Joi.date().iso(),
      to: Joi.date().iso(),
      orderId: uuid,
      before: Joi.date().iso(),
      limit: Joi.number().integer().min(1).max(100).default(50),
    }),
  },
  get: { params: disputeParam },
  create: {
    params: wsParam,
    body: Joi.object({
      orderId: uuid.required(),
      paymentId: uuid,
      // Only read when the order has no online payment to take it from.
      providerCode: Joi.string().trim().min(1).max(50),
      amount: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required(),
      reason: Joi.string()
        .valid(...REASONS)
        .required(),
      openedAt: Joi.date().iso().max('now'),
      respondBy,
      note,
    }),
  },
  update: {
    params: disputeParam,
    body: Joi.object({
      status: Joi.string().valid(...STATUSES),
      respondBy,
      note,
    }).min(1),
  },
};
