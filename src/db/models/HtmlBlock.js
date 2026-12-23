'use strict';

module.exports = (sequelize, DataTypes) => {
  // The HTML and CSS behind one `html_block` element as it is being edited (migrations 767, 770; modules/customCode/htmlBlocks.js).
  const HtmlBlock = sequelize.define(
    'HtmlBlock',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      blockId: { type: DataTypes.STRING(24), allowNull: false, field: 'block_id' },
      html: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      css: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      updatedBy: { type: DataTypes.UUID, allowNull: true, field: 'updated_by' },
      // The version a shopper sees where a page names none (HtmlBlockVersion).
      publishedVersion: { type: DataTypes.STRING(16), allowNull: true, field: 'published_version' },
    },
    { tableName: 'html_blocks' }
  );
  return HtmlBlock;
};
