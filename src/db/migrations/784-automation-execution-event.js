'use strict';

const { guarded } = require('../migrationGuards');

/**
 * automation_executions.event_id: the outbox event that started the sequence.
 * The consumer's job is run again when its worker stops half way; with the
 * event on the row, and unique for the rule, the second run finds the sequence
 * already started instead of sending its first message twice. Null on the rows
 * from before.
 *
 * The partial index is for the sweep that takes up a sequence its worker left
 * (automationExecutor.resumeLost): only the unfinished ones are in it.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    queryInterface = guarded(queryInterface);
    await queryInterface.addColumn('automation_executions', 'event_id', { type: Sequelize.UUID, allowNull: true });
    await queryInterface.addIndex('automation_executions', ['rule_id', 'trigger', 'event_id'], {
      unique: true,
      name: 'automation_executions_rule_event_uq',
      where: { event_id: { [Sequelize.Op.ne]: null } },
    });
    await queryInterface.addIndex('automation_executions', ['updated_at'], {
      name: 'automation_executions_unfinished_idx',
      where: { status: ['running', 'waiting'] },
    });
  },

  down: async (queryInterface) => {
    queryInterface = guarded(queryInterface);
    await queryInterface.removeIndex('automation_executions', 'automation_executions_unfinished_idx');
    await queryInterface.removeIndex('automation_executions', 'automation_executions_rule_event_uq');
    await queryInterface.removeColumn('automation_executions', 'event_id');
  },
};
