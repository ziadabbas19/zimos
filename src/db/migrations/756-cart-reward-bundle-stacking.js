'use strict';

const { guarded } = require('../migrationGuards');

/**
 * Whether a store's discount reward is also taken off what a bundle or a
 * combo already made cheaper (cartRewards/cartRewardRules.bestTierReward):
 *
 * cart_reward_settings.allow_bundle_stacking   BOOLEAN NOT NULL DEFAULT true
 *   true   off the whole subtotal, as every store's is today
 *   false  off the other lines only; the thresholds still count them all, and
 *          a free-shipping reward is given either way
 *
 * Additive and run-twice safe: a constant default (a catalog change, no table
 * rewrite), added only when missing. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    await qi.addColumn('cart_reward_settings', 'allow_bundle_stacking', {
      type: Sequelize.DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    });
  },

  down: async (queryInterface) => {
    const qi = guarded(queryInterface);
    await qi.removeColumn('cart_reward_settings', 'allow_bundle_stacking');
  },
};
