'use strict';

const { guarded } = require('../migrationGuards');

/**
 * The till in the dashboard (modules/pos, STORE_FEATURES pos).
 *
 * A till sale is an order (source 'pos'); what only a till knows goes on it:
 *
 *   orders.pos_location_id           where it was sold (stock_locations), for the
 *                                    stock taken and the sales by location report
 *   orders.pos_user_id               the member who rang it up, for sales by staff
 *   orders.pos_cash_received_amount  cash handed over, minor units; the change is
 *                                    this less the total, so a reprinted receipt
 *                                    says what was given back. Null for card.
 *
 * Partial indexes: only till sales have these, and the reports read them by
 * store and date.
 *
 * payment_method gains 'cash': paid at the counter, in hand. 'cod' would put the
 * sale in the confirmation queue and the cash-on-delivery figures. ALTER TYPE
 * ... ADD VALUE runs outside a transaction here (sequelize-cli wraps no
 * migration in one, see 100-…) and IF NOT EXISTS makes a re-run harmless.
 *
 * No till session or shift (opening and closing cash) yet: nothing here needs
 * one to be right, and the cash taken per location and member is already in
 * the reports. Additive only.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    const run = (sql) => queryInterface.sequelize.query(sql);

    await run(`ALTER TYPE "enum_orders_payment_method" ADD VALUE IF NOT EXISTS 'cash';`);

    await qi.addColumn('orders', 'pos_location_id', {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: 'stock_locations', key: 'id' },
      onDelete: 'SET NULL',
    });
    await qi.addColumn('orders', 'pos_user_id', {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: 'users', key: 'id' },
      onDelete: 'SET NULL',
    });
    await qi.addColumn('orders', 'pos_cash_received_amount', { type: DataTypes.BIGINT, allowNull: true });

    await run('CREATE INDEX IF NOT EXISTS orders_pos_location ON orders (workspace_id, pos_location_id, created_at) WHERE pos_location_id IS NOT NULL');
    await run('CREATE INDEX IF NOT EXISTS orders_pos_user ON orders (workspace_id, pos_user_id, created_at) WHERE pos_user_id IS NOT NULL');
  },
  down: async (queryInterface) => {
    // The 'cash' value stays: removing it means rebuilding the type, and rows may hold it.
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS orders_pos_location');
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS orders_pos_user');
    for (const column of ['pos_cash_received_amount', 'pos_user_id', 'pos_location_id']) {
      await queryInterface.sequelize.query(`ALTER TABLE orders DROP COLUMN IF EXISTS ${column}`);
    }
  },
};
