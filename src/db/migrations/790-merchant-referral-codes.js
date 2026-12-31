'use strict';

const { guarded } = require('../migrationGuards');

/**
 * referral_codes.origin   who the code was made for
 *   'console'    made in the console for an agent, or with none: every code
 *                there is today
 *   'merchant'   a store owner's own code, made from their dashboard
 *                (referrals/merchantReferrals): one an account, by the index
 *
 * A constant default: no rewrite. Run-twice safe (every step guarded). down
 * drops it: the codes stay, and read as any other.
 */

const CHECK = 'referral_codes_origin_check';
const ONE_EACH = 'referral_codes_one_per_merchant';

module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    await qi.addColumn('referral_codes', 'origin', { type: Sequelize.DataTypes.STRING(10), allowNull: false, defaultValue: 'console' });
    await qi.addConstraint('referral_codes', { type: 'check', name: CHECK, fields: ['origin'], where: { origin: ['console', 'merchant'] } });
    await qi.addIndex('referral_codes', ['agent_id'], { name: ONE_EACH, unique: true, where: { origin: 'merchant' } });
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS ${ONE_EACH}`);
    await queryInterface.sequelize.query(`ALTER TABLE referral_codes DROP CONSTRAINT IF EXISTS ${CHECK}`);
    await guarded(queryInterface).removeColumn('referral_codes', 'origin');
  },
};
