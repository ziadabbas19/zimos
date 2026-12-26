'use strict';

const { guarded } = require('../migrationGuards');

/**
 * Stock locations and transfers between them (modules/stockLocations,
 * STORE_FEATURES stock_locations).
 *
 * product_variants.stock_on_hand stays the store's total; these tables only
 * say where it is. The default location has no location_stock rows: it holds
 * what no other location and no transfer in transit holds, so orders,
 * reservations and returns, which work on the total, need nothing new.
 *
 * stock_locations       a shop, a warehouse; one default a store (partial unique
 *                       index), an open name once a store (case ignored).
 * location_stock        units of a variant at a location other than the default.
 * stock_transfers       draft → in_transit → received, or cancelled; `number`
 *                       counts a store's transfers from 1.
 * stock_transfer_items  quantity_sent (what a draft plans, then what left) and
 *                       quantity_received; the product's name, SKU and options
 *                       as they were, so the history reads after a product is
 *                       deleted (variant_id then becomes null).
 *
 * Additive and run-twice safe: new tables only.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    const id = { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') };
    const workspace = { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' };
    const user = { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' };
    const stamps = {
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    };
    const run = (sql) => queryInterface.sequelize.query(sql);

    await qi.createTable('stock_locations', {
      id,
      workspace_id: workspace,
      name: { type: DataTypes.STRING(100), allowNull: false },
      address: { type: DataTypes.STRING(500), allowNull: true },
      is_default: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      archived_at: { type: DataTypes.DATE, allowNull: true },
      ...stamps,
    });
    await run('CREATE UNIQUE INDEX IF NOT EXISTS stock_locations_one_default ON stock_locations (workspace_id) WHERE is_default');
    await run(
      'CREATE UNIQUE INDEX IF NOT EXISTS stock_locations_open_name ON stock_locations (workspace_id, lower(name)) WHERE archived_at IS NULL'
    );

    await qi.createTable('location_stock', {
      id,
      workspace_id: workspace,
      location_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'stock_locations', key: 'id' }, onDelete: 'CASCADE' },
      variant_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'product_variants', key: 'id' }, onDelete: 'CASCADE' },
      quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      ...stamps,
    });
    await run('CREATE UNIQUE INDEX IF NOT EXISTS location_stock_location_variant ON location_stock (location_id, variant_id)');
    await run('CREATE INDEX IF NOT EXISTS location_stock_variant ON location_stock (variant_id)');
    await run(
      `DO $$ BEGIN
         ALTER TABLE location_stock ADD CONSTRAINT location_stock_quantity_not_negative CHECK (quantity >= 0);
       EXCEPTION WHEN duplicate_object THEN NULL; END $$`
    );

    await qi.createTable('stock_transfers', {
      id,
      workspace_id: workspace,
      number: { type: DataTypes.INTEGER, allowNull: false },
      from_location_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'stock_locations', key: 'id' }, onDelete: 'CASCADE' },
      to_location_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'stock_locations', key: 'id' }, onDelete: 'CASCADE' },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'draft' },
      note: { type: DataTypes.STRING(500), allowNull: true },
      created_by_user_id: user,
      sent_by_user_id: user,
      received_by_user_id: user,
      cancelled_by_user_id: user,
      sent_at: { type: DataTypes.DATE, allowNull: true },
      received_at: { type: DataTypes.DATE, allowNull: true },
      cancelled_at: { type: DataTypes.DATE, allowNull: true },
      ...stamps,
    });
    await run('CREATE UNIQUE INDEX IF NOT EXISTS stock_transfers_workspace_number ON stock_transfers (workspace_id, number)');
    await run('CREATE INDEX IF NOT EXISTS stock_transfers_workspace_created ON stock_transfers (workspace_id, created_at DESC)');

    await qi.createTable('stock_transfer_items', {
      id,
      transfer_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'stock_transfers', key: 'id' }, onDelete: 'CASCADE' },
      variant_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'product_variants', key: 'id' }, onDelete: 'SET NULL' },
      product_id: { type: DataTypes.UUID, allowNull: true },
      product_name: { type: DataTypes.STRING(300), allowNull: true },
      sku: { type: DataTypes.STRING(100), allowNull: true },
      option_values: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
      quantity_sent: { type: DataTypes.INTEGER, allowNull: false },
      quantity_received: { type: DataTypes.INTEGER, allowNull: true },
      ...stamps,
    });
    await run('CREATE INDEX IF NOT EXISTS stock_transfer_items_transfer ON stock_transfer_items (transfer_id)');
    // What is in transit for a variant is read under its row lock on every stock decrease.
    await run('CREATE INDEX IF NOT EXISTS stock_transfer_items_variant ON stock_transfer_items (variant_id)');
  },
  down: async (queryInterface) => {
    for (const table of ['stock_transfer_items', 'stock_transfers', 'location_stock', 'stock_locations']) {
      await queryInterface.sequelize.query(`DROP TABLE IF EXISTS ${table}`);
    }
  },
};
