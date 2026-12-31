'use strict';

const Joi = require('joi');
const latinDigits = require('./latinDigits');

/**
 * A phone as an order keeps it: as it was typed, with an Arabic keyboard's
 * digits turned into 0-9. The waybill, the courier and WhatsApp read the
 * order's phone as it is stored, and take no others.
 */
const joiPhone = () => Joi.string().max(32).custom((value) => latinDigits(value));

module.exports = joiPhone;
