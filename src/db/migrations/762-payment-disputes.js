'use strict';

const { guarded } = require('../migrationGuards');

/**
 * payment_disputes: a shopper's bank asking for an online payment back
 * (a chargeback), as the merchant records it from the gateway's own
 * dashboard (modules/paymentDisputes). None of the gateways we connect sends a
 * dispute in its webhooks, so a row is only ever written by a member.
 *
 *   order_id, payment_id   the order, and the payment disputed when it is known
 *   provider_code          the gateway the money went through
 *   amount, currency       minor units, in the order's currency
 *   reason                 fraudulent | not_received | not_as_described | duplicate | other
 *   status                 needs_response | under_review | won | lost | accepted
 *   opened_at, respond_by  when the bank opened it, and the gateway's deadline (a date)
 *   closed_at              set while the status is won, lost or accepted
 *   status_history         every status it had: [{ status, at, userId }]
 *
 * One new table, nothing rewritten.
 */
const REASONS = ['fraudulent', 'not_received', 'not_as_described', 'duplicate', 'other'];
const STATUSES = ['needs_response', 'under_review', 'won', 'lost', 'accepted'];
const quoted = (values) => values.map((v) => `'${v}'`).join(', ');

module.exports = {
  up: async (queryInterface, Sequelize) => {
    const qi = guarded(queryInterface);
    const { DataTypes } = Sequelize;
    await qi.createTable('payment_disputes', {
      id: { type: DataTypes.UUID, primaryKey: true, defaultValue: Sequelize.literal('gen_random_uuid()') },
      workspace_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'workspaces', key: 'id' }, onDelete: 'CASCADE' },
      order_id: { type: DataTypes.UUID, allowNull: false, references: { model: 'orders', key: 'id' }, onDelete: 'CASCADE' },
      payment_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'payments', key: 'id' }, onDelete: 'SET NULL' },
      provider_code: { type: DataTypes.STRING(50), allowNull: false },
      amount: { type: DataTypes.BIGINT, allowNull: false },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      reason: { type: DataTypes.STRING(30), allowNull: false },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'needs_response' },
      opened_at: { type: DataTypes.DATE, allowNull: false },
      respond_by: { type: DataTypes.DATEONLY, allowNull: true },
      closed_at: { type: DataTypes.DATE, allowNull: true },
      note: { type: DataTypes.TEXT, allowNull: true },
      recorded_by_user_id: { type: DataTypes.UUID, allowNull: true, references: { model: 'users', key: 'id' }, onDelete: 'SET NULL' },
      status_history: { type: DataTypes.JSONB, allowNull: false, defaultValue: Sequelize.literal("'[]'::jsonb") },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.literal('NOW()') },
    });
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        ALTER TABLE payment_disputes ADD CONSTRAINT payment_disputes_amount_positive CHECK (amount > 0);
        ALTER TABLE payment_disputes ADD CONSTRAINT payment_disputes_reason_known CHECK (reason IN (${quoted(REASONS)}));
        ALTER TABLE payment_disputes ADD CONSTRAINT payment_disputes_status_known CHECK (status IN (${quoted(STATUSES)}));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await qi.addIndex('payment_disputes', ['workspace_id', 'opened_at'], { name: 'payment_disputes_workspace_opened_idx' });
    await qi.addIndex('payment_disputes', ['workspace_id', 'closed_at'], { name: 'payment_disputes_workspace_closed_idx' });
    await qi.addIndex('payment_disputes', ['order_id'], { name: 'payment_disputes_order_idx' });
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS payment_disputes');
  },
};
