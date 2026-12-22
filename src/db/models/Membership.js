'use strict';

module.exports = (sequelize, DataTypes) => {
  const Membership = sequelize.define(
    'Membership',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      workspaceId: { type: DataTypes.UUID, allowNull: false, field: 'workspace_id' },
      // Null until a pending invite (status 'invited', keyed on invitedEmail)
      // is accepted and linked to a real user account.
      userId: { type: DataTypes.UUID, allowNull: true, field: 'user_id' },
      roleId: { type: DataTypes.UUID, allowNull: false, field: 'role_id' },
      status: {
        type: DataTypes.ENUM('active', 'invited', 'suspended'),
        allowNull: false,
        defaultValue: 'active',
      },
      invitedEmail: { type: DataTypes.STRING, allowNull: true, field: 'invited_email' },
      // The invite link's token (workspaces/inviteAcceptance.js, migration
      // 726): only its SHA-256 is stored, never sent back by the API.
      inviteTokenHash: { type: DataTypes.STRING(64), allowNull: true, field: 'invite_token_hash' },
      inviteExpiresAt: { type: DataTypes.DATE, allowNull: true, field: 'invite_expires_at' },
      inviteAcceptedAt: { type: DataTypes.DATE, allowNull: true, field: 'invite_accepted_at' },
      // Dashboard routes this member pinned in the sidebar (migration 173).
      navShortcuts: { type: DataTypes.JSONB, allowNull: false, defaultValue: [], field: 'nav_shortcuts' },
      // The Home page's shortcuts row as this member arranged it (migration
      // 734, dashboard/homeShortcuts.js); null until they do. Theirs alone: the
      // team list never sends it (toJSON below).
      homeShortcuts: { type: DataTypes.JSONB, allowNull: true, field: 'home_shortcuts' },
      // The phone's bottom bar as this member arranged it (migration 746,
      // dashboard/homeShortcuts.js MOBILE_NAV); null until they do. Theirs alone, as above.
      mobileNav: { type: DataTypes.JSONB, allowNull: true, field: 'mobile_nav' },
      // The tables this member put on the Home page (migration 765, dashboard/homePanels.js); null until they choose. Theirs alone, as above.
      homePanels: { type: DataTypes.JSONB, allowNull: true, field: 'home_panels' },
      // The cards on this member's Analytics page (migration 757,
      // analytics/board/boardCards.js); null until they arrange it. Theirs alone, as above.
      analyticsBoard: { type: DataTypes.JSONB, allowNull: true, field: 'analytics_board' },
      // The reports this member pinned (migration 758, analytics/board/boardRoutes.js).
      analyticsPins: { type: DataTypes.JSONB, allowNull: true, field: 'analytics_pins' },
      // How that board is drawn: widths, sections, currency (migration 759, analytics/board/boardCards.js).
      analyticsBoardLook: { type: DataTypes.JSONB, allowNull: true, field: 'analytics_board_look' },
    },
    {
      tableName: 'memberships',
      indexes: [
        { unique: true, fields: ['workspace_id', 'user_id'] },
        { fields: ['user_id'] },
      ],
    }
  );

  Membership.prototype.toJSON = function toJSON() {
    const values = { ...this.get() };
    delete values.inviteTokenHash;
    delete values.homeShortcuts;
    delete values.mobileNav;
    delete values.homePanels;
    delete values.analyticsBoard;
    delete values.analyticsPins;
    delete values.analyticsBoardLook;
    return values;
  };

  Membership.associate = (models) => {
    Membership.belongsTo(models.Workspace, { foreignKey: 'workspaceId', as: 'workspace' });
    Membership.belongsTo(models.User, { foreignKey: 'userId', as: 'user' });
    Membership.belongsTo(models.Role, { foreignKey: 'roleId', as: 'role' });
  };

  return Membership;
};
