'use strict';

const { guarded } = require('../migrationGuards');

/**
 * Whether a store's free-shipping reward and its discount reward are given
 * together (cartRewards/cartRewardRules.bestTierReward):
 *
 * cart_reward_settings.allow_free_shipping_stacking   BOOLEAN NOT NULL DEFAULT false
 *   true   a cart that reached both gets the discount and ships free
 *   false  it gets whichever saves more, as every store does today; no store's
 *          orders are priced differently until its merchant switches it on
 *
 * Additive and run-twice safe: a constant default (a catalog change, no table
 * rewrite), added only when missing. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    await qi.addColumn('cart_reward_settings', 'allow_free_shipping_stacking', {
      type: Sequelize.DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    });
  },

  down: async (queryInterface) => {
    const qi = guarded(queryInterface);
    await qi.removeColumn('cart_reward_settings', 'allow_free_shipping_stacking');
  },
};
