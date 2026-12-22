'use strict';

const { guarded } = require('../migrationGuards');

/**
 * memberships.home_panels   JSONB NULL
 *   the tables this member put on the dashboard's Home page, in order: ids from
 *   the catalogue in modules/dashboard/homePanels.js. Per membership, as the
 *   page's shortcuts are (734). NULL: never arranged, so the default ones; []
 *   when they took every one off.
 *
 * A nullable column with no default: no rewrite, run-twice safe. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('memberships', 'home_panels', { type: Sequelize.DataTypes.JSONB, allowNull: true });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('memberships', 'home_panels');
  },
};
