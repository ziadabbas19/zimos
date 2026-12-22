'use strict';

/** A rate the store wrote for reading its analytics in another currency (migration 761, currencies/exchangeRates.js). */
module.exports = (sequelize, DataTypes) => {
  const StoreExchangeRate = sequelize.define(
    'StoreExchangeRate',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      baseCurrency: { type: DataTypes.STRING(3), allowNull: false, field: 'base_currency' },
      rate: { type: DataTypes.DECIMAL(18, 6), allowNull: false },
      setByUserId: { type: DataTypes.UUID, allowNull: true, field: 'set_by_user_id' },
    },
    { tableName: 'store_exchange_rates', indexes: [{ unique: true, fields: ['workspace_id', 'currency'] }] }
  );
  StoreExchangeRate.associate = (models) => {
    StoreExchangeRate.belongsTo(models.Workspace, { foreignKey: 'workspaceId', as: 'workspace' });
    StoreExchangeRate.belongsTo(models.User, { foreignKey: 'setByUserId', as: 'setBy' });
  };
  return StoreExchangeRate;
};
