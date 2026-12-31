'use strict';

const db = require('../../db/models');
const { NotFoundError } = require('../../core/errors/AppError');

/**
 * Changes part of a store's row. `change(workspace, transaction)` is given the
 * row as it is now, locked, and returns the columns to write.
 *
 * `settings` and `theme_settings` are one JSON value each: a writer that read
 * the row without this lock would write back the other keys as it had seen
 * them, and undo a page somebody else saved in between. So everything that
 * changes a key of either goes through here (or takes the same lock itself).
 */
async function changeWorkspace(workspaceId, change, { transaction } = {}) {
  if (!transaction) return db.sequelize.transaction((t) => changeWorkspace(workspaceId, change, { transaction: t }));
  const workspace = await db.Workspace.findByPk(workspaceId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!workspace) throw new NotFoundError('Workspace');
  await workspace.update(await change(workspace, transaction), { transaction });
  return workspace;
}

/** One key of a store's settings: `value(workspace)` is what it becomes. Resolves the saved row. */
function changeSetting(workspaceId, key, value, options) {
  return changeWorkspace(workspaceId, (workspace) => ({ settings: { ...(workspace.settings || {}), [key]: value(workspace) } }), options);
}

module.exports = { changeWorkspace, changeSetting };
