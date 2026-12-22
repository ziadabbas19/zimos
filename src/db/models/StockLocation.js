'use strict';

module.exports = (sequelize, DataTypes) => {
  // A place the store keeps units (migration 763, modules/stockLocations). The
  // default one has no LocationStock rows: it holds the rest of each variant's total.
  const StockLocation = sequelize.define(
    'StockLocation',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      name: { type: DataTypes.STRING(100), allowNull: false },
      address: { type: DataTypes.STRING(500), allowNull: true },
      isDefault: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false, field: 'is_default' },
      archivedAt: { type: DataTypes.DATE, allowNull: true, field: 'archived_at' },
    },
    { tableName: 'stock_locations' }
  );
  return StockLocation;
};
