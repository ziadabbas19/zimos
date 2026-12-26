'use strict';

const db = require('../../db/models');
const { NotFoundError } = require('../../core/errors/AppError');

/**
 * The store look waiting as a draft (websites.look_draft, migration 766), for
 * whoever is not the editor. It is { look, base }: what was edited, beside
 * what was live when the editing started, so only the keys that differ are the
 * draft's own. Same rule as the dashboard's lookDraft.ts, which opens on it.
 */

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
const liveLook = (workspace) => ({ logoUrl: workspace.logoUrl || null, themeSettings: workspace.themeSettings || {} });

/** What the store would look like with the draft put live over what it is today. */
function withDraft(live, draft) {
  if (!draft || !draft.look || !draft.base) return live;
  const { look, base } = draft;
  const themeSettings = { ...live.themeSettings };
  for (const key of new Set([...Object.keys(look.themeSettings), ...Object.keys(base.themeSettings)])) {
    if (same(look.themeSettings[key], base.themeSettings[key])) continue;
    if (look.themeSettings[key] === undefined) delete themeSettings[key];
    else themeSettings[key] = look.themeSettings[key];
  }
  return { themeSettings, logoUrl: same(look.logoUrl, base.logoUrl) ? live.logoUrl : look.logoUrl || null };
}

/** `change(look)` edits a copy of the waiting look, which waits again. Locked, so two changes at once both stay. */
async function editLookDraft(workspaceId, websiteId, change) {
  return db.sequelize.transaction(async (transaction) => {
    const website = await db.Website.findOne({ where: { id: websiteId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!website) throw new NotFoundError('Website');
    const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'logoUrl', 'themeSettings'], transaction });
    const live = liveLook(workspace);
    const look = JSON.parse(JSON.stringify(withDraft(live, website.lookDraft)));
    change(look);
    // A site no shopper is served keeps its look whole, whatever the live one changes to (siteCopies.js).
    const { copiesOn, wholeLook } = require('./siteCopies');
    const next = copiesOn() && website.status !== 'published' ? wholeLook(look) : same(look, live) ? null : { look, base: live };
    await website.update({ lookDraft: next }, { transaction });
    return look;
  });
}

module.exports = { liveLook, withDraft, editLookDraft };
