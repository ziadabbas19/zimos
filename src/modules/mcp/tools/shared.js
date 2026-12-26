'use strict';

const Joi = require('joi');

/**
 * What the assistant's tools share. Money leaves and enters here in the
 * currency's main unit (150 is 150 EGP): the rest of the system counts minor
 * units, and a model that reads "15000" sooner or later says fifteen thousand.
 */
const major = (minor) => (minor === null || minor === undefined ? null : Number(minor) / 100);
const minor = (amount) => (amount === null || amount === undefined ? amount : Math.round(amount * 100));
const price = () => Joi.number().min(0).max(100000000).precision(2);

const uuid = () => Joi.string().uuid();
const day = () => Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const pictureUrl = () => Joi.string().trim().uri({ scheme: ['http', 'https'] }).max(1000);

/** Runs the guards a dashboard route has (subscriptionGuard, confirmedAccount) before a tool. */
async function pass(req, ...guards) {
  for (const guard of guards) {
    await new Promise((resolve, reject) => {
      Promise.resolve(guard(req, null, (err) => (err ? reject(err) : resolve()))).catch(reject);
    });
  }
}

module.exports = { major, minor, price, uuid, day, pictureUrl, pass };
