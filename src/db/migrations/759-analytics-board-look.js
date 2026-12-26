'use strict';

const { guarded } = require('../migrationGuards');

/**
 * What the Analytics board needs beyond its list of cards:
 *
 * memberships.analytics_board_look  JSONB NULL
 *   how this member's board is drawn: the width of a card that is not its own,
 *   the names of the sections, the currency the amounts are read in and
 *   whether the insights are hidden (modules/analytics/board/boardCards.js).
 *   Beside analytics_board and not in it, so that list stays a list of ids.
 *
 * analytics_annotations
 *   what a person wrote on the store's timeline ("a campaign began"), shown
 *   under the charts that run over time. By day, in the store's own time.
 *
 * Additive and run-twice safe: a nullable column and a new table.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.addColumn('memberships', 'analytics_board_look', { type: DataTypes.JSONB, allowNull: true });
    await qi.createTable('analytics_annotations', {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      title: { type: DataTypes.STRING(75), allowNull: false },
      description: { type: DataTypes.STRING(150), allowNull: true },
      category: { type: DataTypes.STRING(20), allowNull: false },
      starts_on: { type: DataTypes.DATEONLY, allowNull: false },
      ends_on: { type: DataTypes.DATEONLY, allowNull: true },
      created_by_user_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await queryInterface.sequelize.query(
      'CREATE INDEX IF NOT EXISTS analytics_annotations_workspace_starts_idx ON analytics_annotations (workspace_id, starts_on)'
    );
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS analytics_annotations');
    await guarded(queryInterface).removeColumn('memberships', 'analytics_board_look');
  },
};
