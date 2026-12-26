'use strict';

const { guarded } = require('../migrationGuards');

/**
 * html_blocks   the merchant's own HTML and CSS behind an `html_block`
 *               element (modules/customCode/htmlBlocks.js, STORE_FEATURES
 *               html_blocks). The page tree only names the block
 *               (props.blockId, pages/pageTree.js) and never holds markup;
 *               the code lives here, one row a block a store.
 *
 *   block_id    the 8–24 letters or digits the element carries; a copied
 *               element names the same block (editing either changes both).
 *   html, css   as typed. The storefront draws them in a sandboxed frame of
 *               their own, never in the store's page.
 *
 * Additive and run-twice safe: one new table. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.createTable('html_blocks', {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      block_id: { type: DataTypes.STRING(24), allowNull: false },
      html: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      css: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      updated_by: { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await qi.addIndex('html_blocks', ['workspace_id', 'block_id'], { name: 'html_blocks_block_uq', unique: true });
  },
  down: async (queryInterface) => {
    await queryInterface.dropTable('html_blocks');
  },
};
