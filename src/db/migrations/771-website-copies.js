'use strict';

const { guarded } = require('../migrationGuards');

/**
 * websites.copy_name   VARCHAR(200) NULL
 *   what the merchant calls a kept copy of the store ("Eid look"), in the
 *   dashboard only: websites.name is read by shoppers (page titles, shared
 *   links), so a copy keeps the store's. NULL: not a copy, or never named.
 *
 * A nullable column with no default: no rewrite, run-twice safe. down drops it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await guarded(queryInterface).addColumn('websites', 'copy_name', { type: Sequelize.DataTypes.STRING(200), allowNull: true });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeColumn('websites', 'copy_name');
  },
};
