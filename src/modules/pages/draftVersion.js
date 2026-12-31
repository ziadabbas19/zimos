'use strict';

const crypto = require('crypto');
const { ConflictError } = require('../../core/errors/AppError');

/**
 * Which draft an editor holds. The editor saves by itself, whole drafts at a
 * time, so one left open in a second tab, or while an assistant edits the same
 * page, would put its old copy back over the newer one. It is sent the
 * draft's version with the draft, gives it back with its save, and a save made
 * over another version is refused.
 *
 * The version is of the content, so nothing is stored for it, and a change of
 * the page's name or a publish is not a newer draft.
 *
 * What else is saved whole is guarded the same way, as CHANGED_ELSEWHERE: a
 * blog post, a course's outline and details, a saved section, a split test's
 * versions.
 */

/** JSONB gives keys back in an order of its own: the same content reads the same however it is ordered. */
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
}

const versionOf = (draft) =>
  crypto.createHash('sha256').update(JSON.stringify(ordered(draft === undefined ? null : draft)), 'utf8').digest('hex').slice(0, 16);

/**
 * 409 when `held`, the version the editor's save was made over, is not the
 * stored one's. A client that sends none is not checked, and a save of what is
 * stored already takes nothing away.
 */
function assertNotNewer(held, stored, next, message = 'This was changed somewhere else', code = 'CHANGED_ELSEWHERE') {
  if (held === undefined) return;
  const now = versionOf(stored);
  if (now !== held && now !== versionOf(next)) throw new ConflictError(message, code);
}

module.exports = { versionOf, assertNotNewer };
