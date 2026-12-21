'use strict';

const Joi = require('joi');
const { COMPARES } = require('./reportsService');

/**
 * What a report is compared with, as query fields: one of COMPARES, and the
 * two dates of a custom comparison (both or neither do anything without it).
 */
const customDate = Joi.date().iso().when('compare', { is: 'custom', then: Joi.required(), otherwise: Joi.optional() });

module.exports = {
  compareQuery: {
    compare: Joi.string()
      .valid(...COMPARES)
      .optional(),
    compareFrom: customDate,
    compareTo: customDate,
  },
};
