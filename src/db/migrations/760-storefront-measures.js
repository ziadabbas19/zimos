'use strict';

const { guarded } = require('../migrationGuards');

/**
 * What the storefront measured, kept beside its events and never among them
 * (modules/analytics/storefrontMeasures.js):
 *
 * page_speed_samples   one page load: the largest paint and the slowest
 *                      response to a press in milliseconds, and how far the
 *                      page shifted. A figure the browser cannot measure is NULL.
 * store_searches       one search of the shop and how many products it found.
 *
 * Both hold no visitor, only the session. Two new tables, nothing rewritten.
 */
const TABLES = ['page_speed_samples', 'store_searches'];

module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    const common = {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      session_id: { type: DataTypes.STRING(64), allowNull: false },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    };
    await qi.createTable('page_speed_samples', {
      ...common,
      path: { type: DataTypes.STRING(500), allowNull: false },
      device: { type: DataTypes.STRING(20), allowNull: true },
      lcp_ms: { type: DataTypes.INTEGER, allowNull: true },
      inp_ms: { type: DataTypes.INTEGER, allowNull: true },
      cls: { type: DataTypes.DECIMAL(6, 3), allowNull: true },
    });
    await qi.createTable('store_searches', {
      ...common,
      query: { type: DataTypes.STRING(100), allowNull: false },
      results: { type: DataTypes.INTEGER, allowNull: false },
    });
    for (const table of TABLES) {
      await queryInterface.sequelize.query(`CREATE INDEX IF NOT EXISTS ${table}_workspace_created_idx ON ${table} (workspace_id, created_at)`);
    }
  },

  down: async (queryInterface) => {
    for (const table of TABLES) await queryInterface.sequelize.query(`DROP TABLE IF EXISTS ${table}`);
  },
};
