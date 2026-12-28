'use strict';

const { guarded } = require('../migrationGuards');

/**
 * product_variants.position   INTEGER NULL
 *   the variant's place on its product, first to last, once the merchant has
 *   set an order (catalog/variantOrder.js). Null, what every variant has
 *   today: the order the database gives them in, as before.
 *
 * No default: no rewrite, run-twice safe. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('product_variants', 'position', { type: Sequelize.DataTypes.INTEGER, allowNull: true });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('product_variants', 'position');
  },
};
