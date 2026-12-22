'use strict';

module.exports = (sequelize, DataTypes) => {
  // Units of a variant at a location other than the default (migration 763).
  // Written only by modules/stockLocations, under the variant's row lock.
  const LocationStock = sequelize.define(
    'LocationStock',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      locationId: { type: DataTypes.UUID, allowNull: false, field: 'location_id' },
      variantId: { type: DataTypes.UUID, allowNull: false, field: 'variant_id' },
      quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    },
    { tableName: 'location_stock' }
  );
  return LocationStock;
};
