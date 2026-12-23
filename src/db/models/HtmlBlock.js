'use strict';

module.exports = (sequelize, DataTypes) => {
  // The HTML and CSS behind one `html_block` element (migration 767, modules/customCode/htmlBlocks.js).
  const HtmlBlock = sequelize.define(
    'HtmlBlock',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      blockId: { type: DataTypes.STRING(24), allowNull: false, field: 'block_id' },
      html: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      css: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      updatedBy: { type: DataTypes.UUID, allowNull: true, field: 'updated_by' },
    },
    { tableName: 'html_blocks' }
  );
  return HtmlBlock;
};
