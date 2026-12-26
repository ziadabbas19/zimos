'use strict';

const { guarded } = require('../migrationGuards');

/**
 * customer_history   closed orders from before a store came to Zimos (an
 *                    export from the shop or the courier), read by
 *                    risk/deliveryOdds.js to tell a merchant how likely an
 *                    order is to be delivered. Never part of orders: no
 *                    money, stock or report reads it.
 *
 *   phone_hash   the phone's fingerprint, never the number: the first 32 hex
 *                of sha256(PEPPER + '0' + its last 10 digits), the pepper in
 *                deliveryOdds.js. No names and no addresses are kept.
 *   outcome      1 delivered · 2 returned (refused at the door) · 3 cancelled
 *                · 0 not the customer's doing (a duplicate, out of stock, a
 *                wrong number), which is kept and never counted.
 *   source, order_code   where the row came from; one order of a source is
 *                one row, so importing the same file twice adds nothing.
 *
 * Platform-wide, like the platform blocklist: a merchant only ever sees the
 * counts on a phone, never another store's order.
 *
 * customers_phone_normalized_idx   the same phone across every store, which
 *   the odds count on (a customer row is one store's). Built concurrently on
 *   a live database (migrationGuards).
 *
 * Additive and run-twice safe: one new table and one index. down drops both.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.createTable('customer_history', {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      source: { type: DataTypes.STRING(60), allowNull: false },
      order_code: { type: DataTypes.STRING(60), allowNull: false },
      phone_hash: { type: DataTypes.CHAR(32), allowNull: false },
      outcome: { type: DataTypes.SMALLINT, allowNull: false },
      reason: { type: DataTypes.STRING(80), allowNull: true },
      city: { type: DataTypes.STRING(60), allowNull: true },
      ordered_at: { type: DataTypes.DATEONLY, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await qi.addIndex('customer_history', ['source', 'order_code'], { name: 'customer_history_order_uq', unique: true });
    await qi.addIndex('customer_history', ['phone_hash'], { name: 'customer_history_phone_idx' });
    await qi.addIndex('customers', ['phone_normalized'], { name: 'customers_phone_normalized_idx' });
  },
  down: async (queryInterface) => {
    await guarded(queryInterface).removeIndex('customers', 'customers_phone_normalized_idx');
    await queryInterface.dropTable('customer_history');
  },
};
