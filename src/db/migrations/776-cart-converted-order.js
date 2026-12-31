'use strict';

const { guarded } = require('../migrationGuards');

/**
 * carts.converted_order_id   UUID NULL
 *   the order a cart became, so the same cart sent again (another tab, a
 *   shopper whose first answer never arrived) can be answered with that order.
 *   Null on carts ordered before this and on carts still open.
 *
 * No foreign key: it is only ever looked up together with the store, and a
 * deleted order simply finds nothing. No default, run-twice safe. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('carts', 'converted_order_id', { type: Sequelize.DataTypes.UUID, allowNull: true });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('carts', 'converted_order_id');
  },
};
