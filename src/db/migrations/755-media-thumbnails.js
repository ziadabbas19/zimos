'use strict';

const { guarded } = require('../migrationGuards');

/**
 * A small copy of each picture in the media library, for its grid of tiles
 * (media/mediaThumbnails): a page of it used to load every original.
 *
 * media_assets.thumbnail_url   VARCHAR(1000) NULL   its address; a picture that needs none
 *                                                   (an icon, a GIF) points at itself
 * media_assets.thumbnail_path  VARCHAR(1000) NULL   its storage key, deleted with the picture
 *
 * Additive and run-twice safe: nullable columns, added only when missing. The
 * pictures already there get theirs the first time the library lists them.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const column = { type: Sequelize.DataTypes.STRING(1000), allowNull: true };
    await qi.addColumn('media_assets', 'thumbnail_url', column);
    await qi.addColumn('media_assets', 'thumbnail_path', column);
  },

  down: async (queryInterface) => {
    const qi = guarded(queryInterface);
    await qi.removeColumn('media_assets', 'thumbnail_path');
    await qi.removeColumn('media_assets', 'thumbnail_url');
  },
};
