'use strict';

const { guarded } = require('../migrationGuards');

/**
 * The Analytics page as a board of cards:
 *
 * memberships.analytics_board   JSONB NULL
 *   the cards this member put on their board, in order: ids from the catalogue
 *   in modules/analytics/board/boardCards.js. Per membership, as the Home
 *   page's shortcuts are (734). NULL: never arranged, so the default board.
 * workspaces.analytics_targets  JSONB NULL
 *   what the store wants to reach each month, by metric, in the unit the
 *   reports answer in (money in minor units). NULL: no targets.
 *
 * Additive and run-twice safe: two nullable columns, no default, no backfill.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    await qi.addColumn('memberships', 'analytics_board', { type: Sequelize.DataTypes.JSONB, allowNull: true });
    await qi.addColumn('workspaces', 'analytics_targets', { type: Sequelize.DataTypes.JSONB, allowNull: true });
  },
  down: async (queryInterface) => {
    const qi = guarded(queryInterface);
    await qi.removeColumn('workspaces', 'analytics_targets');
    await qi.removeColumn('memberships', 'analytics_board');
  },
};
