'use strict';

const { guarded } = require('../migrationGuards');

/**
 * websites.look_draft   JSONB NULL
 *   the store look (theme, colours, logo, header, footer, announcement bar) as
 *   the merchant is still editing it: { look, base }, each the logoUrl and
 *   themeSettings the editor would save, `base` being what was live when the
 *   draft was started. The dashboard reads it back; the storefront never does.
 *   Publishing writes the look to the workspace and empties it. NULL: nothing
 *   waiting.
 *
 * A nullable column with no default: no rewrite, run-twice safe. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('websites', 'look_draft', { type: Sequelize.DataTypes.JSONB, allowNull: true });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('websites', 'look_draft');
  },
};
