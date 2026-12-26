'use strict';

module.exports = (sequelize, DataTypes) => {
  // A line of a transfer (migration 763). quantitySent is what a draft plans,
  // then what left; sent − received is lost. Name, SKU and options are kept as
  // they were, so the line still reads once its product is deleted.
  const StockTransferItem = sequelize.define(
    'StockTransferItem',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      transferId: { type: DataTypes.UUID, allowNull: false, field: 'transfer_id' },
      variantId: { type: DataTypes.UUID, allowNull: true, field: 'variant_id' },
      productId: { type: DataTypes.UUID, allowNull: true, field: 'product_id' },
      productName: { type: DataTypes.STRING(300), allowNull: true, field: 'product_name' },
      sku: { type: DataTypes.STRING(100), allowNull: true },
      optionValues: { type: DataTypes.JSONB, allowNull: false, defaultValue: {}, field: 'option_values' },
      quantitySent: { type: DataTypes.INTEGER, allowNull: false, field: 'quantity_sent' },
      quantityReceived: { type: DataTypes.INTEGER, allowNull: true, field: 'quantity_received' },
    },
    { tableName: 'stock_transfer_items' }
  );
  return StockTransferItem;
};
