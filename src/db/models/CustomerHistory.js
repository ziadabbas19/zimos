'use strict';

module.exports = (sequelize, DataTypes) => {
  // A closed order from before a store came to Zimos, by its phone's fingerprint
  // only (migration 769, risk/deliveryOdds.js, scripts/import-customer-history.js).
  const CustomerHistory = sequelize.define(
    'CustomerHistory',
    {
      id: { type: DataTypes.BIGINT, autoIncrement: true, primaryKey: true },
      source: { type: DataTypes.STRING(60), allowNull: false },
      orderCode: { type: DataTypes.STRING(60), allowNull: false, field: 'order_code' },
      phoneHash: { type: DataTypes.CHAR(32), allowNull: false, field: 'phone_hash' },
      outcome: { type: DataTypes.SMALLINT, allowNull: false },
      reason: { type: DataTypes.STRING(80), allowNull: true },
      city: { type: DataTypes.STRING(60), allowNull: true },
      orderedAt: { type: DataTypes.DATEONLY, allowNull: true, field: 'ordered_at' },
    },
    { tableName: 'customer_history', updatedAt: false }
  );
  return CustomerHistory;
};
