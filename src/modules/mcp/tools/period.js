'use strict';

const db = require('../../../db/models');
const { ValidationError } = require('../../../core/errors/AppError');
const { zonedMidnight, zonedParts } = require('../../../core/utils/zonedMonth');
const { day } = require('./shared');

/**
 * The days a report covers, and a one-minute cache of its answer: an assistant
 * often asks the same thing twice, and each report reads the whole period from
 * Postgres.
 */

const TTL_MS = 60 * 1000;
const MAX_KEPT = 500;
const DEFAULT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const kept = new Map(); // key → { read: Promise, until }

function keep(key, read, ttlMs = TTL_MS) {
  const hit = kept.get(key);
  if (hit && hit.until > Date.now()) return hit.read;
  if (kept.size >= MAX_KEPT) kept.clear();
  // The promise is kept, so questions asked together share one read.
  const reading = read().catch((err) => {
    kept.delete(key);
    throw err;
  });
  kept.set(key, { read: reading, until: Date.now() + ttlMs });
  return reading;
}

const range = {
  from: day().description('First day, YYYY-MM-DD in the store\'s time zone. Leave both out for the last 30 days'),
  to: day().description('Last day, included'),
};

/** The days asked for as instants, from midnight to midnight in the store's time zone. */
async function windowOf(workspaceId, { from, to }) {
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['timezone'] });
  const tz = (workspace && workspace.timezone) || 'UTC';
  const today = zonedParts(new Date(), tz);
  const at = (text, plus, field) => {
    const [y, m, d] = text.split('-').map(Number);
    const real = new Date(Date.UTC(y, m - 1, d));
    if (real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) throw new ValidationError([{ field, message: 'Not a day of the calendar' }]);
    return zonedMidnight(y, m - 1, d + plus, tz);
  };
  const end = to ? at(to, 1, 'to') : zonedMidnight(today.year, today.month - 1, today.day + 1, tz);
  const start = from ? at(from, 0, 'from') : new Date(end.getTime() - DEFAULT_DAYS * DAY_MS);
  if (start >= end) throw new ValidationError([{ field: 'from', message: '"from" must not be after "to"' }]);
  return { from: start, to: end };
}

/** A report for those days, cached for a minute. `name` must differ for every other argument. */
async function reportOf(name, workspaceId, args, load) {
  const window = await windowOf(workspaceId, args);
  return keep([workspaceId, name, window.from.getTime(), window.to.getTime(), args.limit || ''].join(':'), () => load(window));
}

module.exports = { keep, range, windowOf, reportOf, forget: () => kept.clear() };
