'use strict';

const { guarded } = require('../migrationGuards');

/**
 * An HTML block's code waits for Publish, like the page around it
 * (modules/customCode/htmlBlocks.js). Until now a save was live at once.
 *
 * html_blocks.html, .css      from now on the code as the merchant is still
 *                             editing it: the editor's preview draws it, a
 *                             shopper never does.
 * html_blocks.published_version
 *                             the version a shopper sees where a page names
 *                             the block without one; NULL: none yet.
 *
 * html_block_versions         the code as it went live, one row each time it
 *                             changed and was published, never edited after.
 *   version                   the first 16 hex of sha256(html \0 css).
 *                             A published page names the version it went
 *                             live with (props.version in the revision's
 *                             snapshot), so going back to an older revision
 *                             of a website or a funnel brings back its code.
 *
 * Blocks saved before this were already live: each becomes its first
 * published version. Additive and run-twice safe; down drops what it added.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.addColumn('html_blocks', 'published_version', { type: DataTypes.STRING(16), allowNull: true });
    await qi.createTable('html_block_versions', {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      block_id: { type: DataTypes.STRING(24), allowNull: false },
      version: { type: DataTypes.STRING(16), allowNull: false },
      html: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      css: { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await qi.addIndex('html_block_versions', ['workspace_id', 'block_id', 'version'], { name: 'html_block_versions_uq', unique: true });
    await queryInterface.sequelize.query(`
      INSERT INTO html_block_versions (workspace_id, block_id, version, html, css)
      SELECT workspace_id, block_id, substr(encode(sha256(convert_to(html, 'UTF8') || decode('00', 'hex') || convert_to(css, 'UTF8')), 'hex'), 1, 16), html, css
        FROM html_blocks
       WHERE published_version IS NULL AND (btrim(html) <> '' OR btrim(css) <> '')
      ON CONFLICT DO NOTHING`);
    await queryInterface.sequelize.query(`
      UPDATE html_blocks
         SET published_version = substr(encode(sha256(convert_to(html, 'UTF8') || decode('00', 'hex') || convert_to(css, 'UTF8')), 'hex'), 1, 16)
       WHERE published_version IS NULL AND (btrim(html) <> '' OR btrim(css) <> '')`);
  },
  down: async (queryInterface) => {
    await queryInterface.dropTable('html_block_versions');
    await guarded(queryInterface).removeColumn('html_blocks', 'published_version');
  },
};
