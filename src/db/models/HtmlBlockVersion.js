'use strict';

module.exports = (sequelize, DataTypes) => {
  // An HTML block's code as it went live, never edited after (migration 770, modules/customCode/htmlBlocks.js).
  const HtmlBlockVersion = sequelize.define(
    'HtmlBlockVersion',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      blockId: { type: DataTypes.STRING(24), allowNull: false, field: 'block_id' },
      version: { type: DataTypes.STRING(16), allowNull: false },
      html: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      css: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
    },
    { tableName: 'html_block_versions', updatedAt: false }
  );
  return HtmlBlockVersion;
};
