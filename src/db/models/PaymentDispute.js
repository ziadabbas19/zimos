'use strict';

module.exports = (sequelize, DataTypes) => {
  // A chargeback on an online payment, as recorded by the merchant
  // (migration 762, modules/paymentDisputes). Money in minor units, in the
  // order's currency. `closedAt` is set while the status is won, lost or accepted.
  const PaymentDispute = sequelize.define(
    'PaymentDispute',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      orderId: { type: DataTypes.UUID, allowNull: false, field: 'order_id' },
      paymentId: { type: DataTypes.UUID, allowNull: true, field: 'payment_id' },
      providerCode: { type: DataTypes.STRING(50), allowNull: false, field: 'provider_code' },
      amount: { type: DataTypes.BIGINT, allowNull: false },
      currency: { type: DataTypes.STRING(3), allowNull: false },
      reason: { type: DataTypes.STRING(30), allowNull: false },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'needs_response' },
      openedAt: { type: DataTypes.DATE, allowNull: false, field: 'opened_at' },
      respondBy: { type: DataTypes.DATEONLY, allowNull: true, field: 'respond_by' },
      closedAt: { type: DataTypes.DATE, allowNull: true, field: 'closed_at' },
      note: { type: DataTypes.TEXT, allowNull: true },
      recordedByUserId: { type: DataTypes.UUID, allowNull: true, field: 'recorded_by_user_id' },
      statusHistory: { type: DataTypes.JSONB, allowNull: false, defaultValue: [], field: 'status_history' },
    },
    { tableName: 'payment_disputes', indexes: [{ fields: ['workspace_id', 'opened_at'] }, { fields: ['order_id'] }] }
  );
  PaymentDispute.associate = (models) => {
    PaymentDispute.belongsTo(models.Order, { foreignKey: 'orderId', as: 'order' });
    PaymentDispute.belongsTo(models.Payment, { foreignKey: 'paymentId', as: 'payment' });
    PaymentDispute.belongsTo(models.User, { foreignKey: 'recordedByUserId', as: 'recordedBy' });
  };
  return PaymentDispute;
};
