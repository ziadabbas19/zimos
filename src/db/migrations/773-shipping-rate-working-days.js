'use strict';

const { guarded } = require('../migrationGuards');

/**
 * shipping_rates.estimated_delivery_working_days   BOOLEAN NOT NULL DEFAULT false
 *   the rate's delivery estimate counts working days, not every day: the
 *   product page then says "3 to 7 working days". False is what every rate
 *   says today.
 *
 * A constant default: no rewrite, run-twice safe. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('shipping_rates', 'estimated_delivery_working_days', {
      type: Sequelize.DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('shipping_rates', 'estimated_delivery_working_days');
  },
};
