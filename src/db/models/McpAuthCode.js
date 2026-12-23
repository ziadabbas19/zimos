'use strict';

module.exports = (sequelize, DataTypes) => {
  // An AI assistant's one-time code, between the merchant's "Allow" and its key (migration 768, modules/mcp/mcpOauth.js).
  const McpAuthCode = sequelize.define(
    'McpAuthCode',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      userId: { type: DataTypes.UUID, allowNull: false, field: 'user_id' },
      codeHash: { type: DataTypes.STRING(64), allowNull: false, field: 'code_hash' },
      clientHash: { type: DataTypes.STRING(64), allowNull: false, field: 'client_hash' },
      clientName: { type: DataTypes.STRING(100), allowNull: false, field: 'client_name' },
      redirectUri: { type: DataTypes.STRING(1000), allowNull: false, field: 'redirect_uri' },
      codeChallenge: { type: DataTypes.STRING(128), allowNull: false, field: 'code_challenge' },
      scopes: { type: DataTypes.ARRAY(DataTypes.STRING), allowNull: false, defaultValue: [] },
      expiresAt: { type: DataTypes.DATE, allowNull: false, field: 'expires_at' },
    },
    { tableName: 'mcp_auth_codes' }
  );
  return McpAuthCode;
};
