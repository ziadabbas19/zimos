'use strict';

const db = require('../../db/models');

/**
 * The till's one customer for every sale rung up without a phone
 * (pos/posService.js). It is many people, so a rule about one person (one use
 * each, a first order) says nothing of it. The value is no phone at all: no
 * number typed anywhere finds it.
 */
const WALK_IN_PHONE = 'pos-walk-in';

async function isWalkIn(customerId, transaction) {
  if (!customerId) return false;
  const customer = await db.Customer.findByPk(customerId, { attributes: ['id', 'phoneNormalized'], transaction });
  return Boolean(customer) && customer.phoneNormalized === WALK_IN_PHONE;
}

module.exports = { WALK_IN_PHONE, isWalkIn };
