'use strict';

const { guarded } = require('../migrationGuards');

/**
 * memberships.analytics_pins  JSONB NULL
 *   the reports this member pinned to the top of the Analytics reports list,
 *   in the order they pinned them. NULL: none.
 *
 * Additive and run-twice safe: one nullable column, no default, no backfill.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('memberships', 'analytics_pins', { type: Sequelize.DataTypes.JSONB, allowNull: true });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('memberships', 'analytics_pins');
  },
};
