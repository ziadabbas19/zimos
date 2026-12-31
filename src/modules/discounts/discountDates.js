'use strict';

const db = require('../../db/models');
const { zonedMidnight } = require('../../core/utils/zonedMonth');

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A coupon's dates as the moments to save. A day alone is a day of the store:
 * it starts when that day begins in the store's time zone and ends when it is
 * over there, so "until 30 November" still works all through the 30th. A date
 * sent with its time is saved as it is.
 */
async function storeDates(workspaceId, data) {
  const start = DAY.exec(typeof data.startsAt === 'string' ? data.startsAt : '');
  const end = DAY.exec(typeof data.endsAt === 'string' ? data.endsAt : '');
  if (!start && !end) return data;
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'timezone'] });
  const timeZone = (workspace && workspace.timezone) || 'UTC';
  const midnight = ([, year, month, day], after = 0) => zonedMidnight(Number(year), Number(month) - 1, Number(day) + after, timeZone);
  return {
    ...data,
    ...(start ? { startsAt: midnight(start) } : {}),
    ...(end ? { endsAt: new Date(midnight(end, 1).getTime() - 1) } : {}),
  };
}

module.exports = { storeDates };
