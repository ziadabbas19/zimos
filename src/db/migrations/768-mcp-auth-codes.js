'use strict';

const { guarded } = require('../migrationGuards');

/**
 * mcp_auth_codes   one row per "Allow" a merchant pressed for an AI assistant
 *                  (modules/mcp/mcpOauth.js, MCP_ENABLED), until the assistant
 *                  trades it for its key. It lives ten minutes and is deleted
 *                  the moment it is used, so the table stays nearly empty.
 *
 *   code_hash       SHA-256 of the code; the code itself is only in the link
 *                   the assistant was sent back to.
 *   code_challenge  the PKCE challenge the trade has to answer.
 *   client_name     what the assistant called itself: the name its key gets.
 *
 * Additive and run-twice safe: one new table. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.createTable('mcp_auth_codes', {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      user_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'users', key: 'id' }, onDelete: 'CASCADE' },
      code_hash: { type: DataTypes.STRING(64), allowNull: false },
      client_hash: { type: DataTypes.STRING(64), allowNull: false },
      client_name: { type: DataTypes.STRING(100), allowNull: false },
      redirect_uri: { type: DataTypes.STRING(1000), allowNull: false },
      code_challenge: { type: DataTypes.STRING(128), allowNull: false },
      scopes: { type: DataTypes.ARRAY(DataTypes.STRING), allowNull: false, defaultValue: [] },
      expires_at: { type: DataTypes.DATE, allowNull: false },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await qi.addIndex('mcp_auth_codes', ['code_hash'], { name: 'mcp_auth_codes_hash_uq', unique: true });
    await qi.addIndex('mcp_auth_codes', ['expires_at'], { name: 'mcp_auth_codes_expires_idx' });
  },
  down: async (queryInterface) => {
    await queryInterface.dropTable('mcp_auth_codes');
  },
};
