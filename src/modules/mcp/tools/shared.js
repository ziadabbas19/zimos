'use strict';

const Joi = require('joi');
const { ValidationError } = require('../../../core/errors/AppError');

/**
 * What the assistant's tools share. Money leaves and enters here in the
 * currency's main unit (150 is 150 EGP): the rest of the system counts minor
 * units, and a model that reads "15000" sooner or later says fifteen thousand.
 */
const major = (minor) => (minor === null || minor === undefined ? null : Number(minor) / 100);
/** The row with the amounts in `keys` in the main unit. */
const moneyIn = (row, keys) => ({ ...row, ...Object.fromEntries(keys.filter((key) => row[key] !== undefined).map((key) => [key, major(row[key])])) });
const minor = (amount) => (amount === null || amount === undefined ? amount : Math.round(amount * 100));
const price = () => Joi.number().min(0).max(100000000).precision(2);

const uuid = () => Joi.string().uuid();
const day = () => Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const pictureUrl = () => Joi.string().trim().uri({ scheme: ['http', 'https'] }).max(1000);

/** Checks `body` with the dashboard route's schema, so a tool follows the same rules. */
function checked(schema, body) {
  const { error, value } = schema.validate(body, { abortEarly: false, stripUnknown: true });
  if (error) throw new ValidationError(error.details.map((d) => ({ field: d.path.join('.'), message: d.message })));
  return value;
}

/** Runs the guards a dashboard route has (subscriptionGuard, confirmedAccount) before a tool. */
async function pass(req, ...guards) {
  for (const guard of guards) {
    await new Promise((resolve, reject) => {
      Promise.resolve(guard(req, null, (err) => (err ? reject(err) : resolve()))).catch(reject);
    });
  }
}

module.exports = { major, moneyIn, minor, price, uuid, day, pictureUrl, checked, pass };
