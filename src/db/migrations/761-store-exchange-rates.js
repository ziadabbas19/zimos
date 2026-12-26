'use strict';

const { guarded } = require('../migrationGuards');

/**
 * store_exchange_rates: the rates a store keeps for reading its analytics in
 * another currency (modules/currencies/exchangeRates.js). One row a currency:
 *
 *   currency          ISO 4217, never the store's own
 *   base_currency     the store's currency the rate was written against. A
 *                     store that changes its currency keeps the row, but no
 *                     report uses it: 50 EGP to a dollar says nothing of SAR.
 *   rate              how many units of base_currency one unit of currency is
 *                     worth, as the merchant wrote it. Nothing fetches it.
 *   set_by_user_id    who wrote it last, and updated_at when.
 *
 * An order holds no rate (currencies/baseAmounts.js) and none is written on
 * one here: a rate divides what a report shows, never what was charged.
 * A new table, nothing rewritten.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.createTable('store_exchange_rates', {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      base_currency: { type: DataTypes.STRING(3), allowNull: false },
      rate: { type: DataTypes.DECIMAL(18, 6), allowNull: false },
      set_by_user_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await queryInterface.sequelize.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS store_exchange_rates_workspace_currency_idx ON store_exchange_rates (workspace_id, currency)'
    );
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS store_exchange_rates');
  },
};
