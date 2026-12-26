'use strict';

module.exports = (sequelize, DataTypes) => {
  // Units moved from one location to another (migration 763): draft →
  // in_transit → received, or a draft cancelled.
  const StockTransfer = sequelize.define(
    'StockTransfer',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      number: { type: DataTypes.INTEGER, allowNull: false },
      fromLocationId: { type: DataTypes.UUID, allowNull: false, field: 'from_location_id' },
      toLocationId: { type: DataTypes.UUID, allowNull: false, field: 'to_location_id' },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'draft' },
      note: { type: DataTypes.STRING(500), allowNull: true },
      createdByUserId: { type: DataTypes.UUID, allowNull: true, field: 'created_by_user_id' },
      sentByUserId: { type: DataTypes.UUID, allowNull: true, field: 'sent_by_user_id' },
      receivedByUserId: { type: DataTypes.UUID, allowNull: true, field: 'received_by_user_id' },
      cancelledByUserId: { type: DataTypes.UUID, allowNull: true, field: 'cancelled_by_user_id' },
      sentAt: { type: DataTypes.DATE, allowNull: true, field: 'sent_at' },
      receivedAt: { type: DataTypes.DATE, allowNull: true, field: 'received_at' },
      cancelledAt: { type: DataTypes.DATE, allowNull: true, field: 'cancelled_at' },
    },
    { tableName: 'stock_transfers' }
  );

  StockTransfer.associate = (models) => {
    StockTransfer.hasMany(models.StockTransferItem, { foreignKey: 'transferId', as: 'items' });
    StockTransfer.belongsTo(models.StockLocation, { foreignKey: 'fromLocationId', as: 'fromLocation' });
    StockTransfer.belongsTo(models.StockLocation, { foreignKey: 'toLocationId', as: 'toLocation' });
  };
  return StockTransfer;
};
