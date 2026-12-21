'use strict';

/** A note on the store's timeline (migration 759, analytics/board/annotations.js). */
module.exports = (sequelize, DataTypes) => {
  const AnalyticsAnnotation = sequelize.define(
    'AnalyticsAnnotation',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      title: { type: DataTypes.STRING(75), allowNull: false },
      description: { type: DataTypes.STRING(150), allowNull: true },
      category: { type: DataTypes.STRING(20), allowNull: false },
      startsOn: { type: DataTypes.DATEONLY, allowNull: false, field: 'starts_on' },
      endsOn: { type: DataTypes.DATEONLY, allowNull: true, field: 'ends_on' },
      createdByUserId: { type: DataTypes.UUID, allowNull: true, field: 'created_by_user_id' },
    },
    { tableName: 'analytics_annotations', indexes: [{ fields: ['workspace_id', 'starts_on'] }] }
  );
  AnalyticsAnnotation.associate = (models) => {
    AnalyticsAnnotation.belongsTo(models.Workspace, { foreignKey: 'workspaceId', as: 'workspace' });
  };
  return AnalyticsAnnotation;
};
