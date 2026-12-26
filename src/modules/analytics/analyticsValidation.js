'use strict';

const Joi = require('joi');

const rangeQuery = Joi.object({
  from: Joi.date().iso().optional(),
  to: Joi.date().iso().optional(),
});

// --- Web analytics (Umami port) --------------------------------------------
const { FILTER_KEYS, METRIC_TYPES } = require('./webAnalyticsService');

// A filter may be repeated (`?browser=chrome&browser=firefox`) → any match.
const filterValue = Joi.alternatives().try(Joi.string().max(500), Joi.array().items(Joi.string().max(500)).max(50));
const webFilters = Object.fromEntries(FILTER_KEYS.map((k) => [k, filterValue.optional()]));

const webQuery = Joi.object({
  from: Joi.date().iso().optional(),
  to: Joi.date().iso().optional(),
  compare: Joi.string().valid('prev', 'yoy').optional(),
  unit: Joi.string().valid('minute', 'hour', 'day', 'month').optional(),
  tz: Joi.string().max(64).optional(),
  ...webFilters,
});
const wsParams = Joi.object({ workspaceId: Joi.string().uuid().required() });

module.exports = {
  webStats: { params: wsParams, query: webQuery },
  webSeries: { params: wsParams, query: webQuery },
  webMetrics: {
    params: wsParams,
    query: webQuery.keys({
      type: Joi.string().valid(...METRIC_TYPES).required(),
      limit: Joi.number().integer().min(1).max(500).optional(),
    }),
  },
  webWeekly: { params: wsParams, query: webQuery },
  webRealtime: { params: wsParams, query: Joi.object({ tz: Joi.string().max(64).optional(), ...webFilters }) },
  overview: {
    params: wsParams,
    query: rangeQuery.keys({
      compare: Joi.string().valid('previous', 'none').optional(),
      funnelId: Joi.string().uuid().optional(),
      currency: Joi.string().length(3).uppercase().optional(),
    }),
  },
  attribution: {
    params: wsParams,
    query: rangeQuery.keys({
      groupBy: Joi.string().valid('source', 'medium', 'campaign', 'content').optional(),
      // Which of the order's touches gets the sale (analytics/orderTouch.js).
      touch: Joi.string().valid('first', 'last').optional(),
      funnelId: Joi.string().uuid().optional(),
      utm_source: Joi.string().max(100).optional(),
      utm_medium: Joi.string().max(100).optional(),
      utm_campaign: Joi.string().max(150).optional(),
      utm_content: Joi.string().max(255).optional(),
    }),
  },
  live: { params: wsParams, query: Joi.object({ funnelId: Joi.string().uuid().optional() }) },
  liveCount: { params: wsParams },
  liveTicket: { params: wsParams },
  summary: {
    params: Joi.object({ workspaceId: Joi.string().uuid().required() }),
    query: rangeQuery,
  },
  funnels: {
    params: Joi.object({ workspaceId: Joi.string().uuid().required() }),
    query: rangeQuery,
  },
  funnelDetail: {
    params: Joi.object({
      workspaceId: Joi.string().uuid().required(),
      funnelId: Joi.string().uuid().required(),
    }),
    query: rangeQuery,
  },
};
