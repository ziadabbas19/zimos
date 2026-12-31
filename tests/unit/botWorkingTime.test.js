'use strict';

// The WhatsApp bot's hours (whatsapp/bot/botService.isWorkingTime).

const { isWorkingTime } = require('../../src/modules/whatsapp/bot/botService');

// 2026-12-31 is a Thursday, 2027-01-01 a Friday, 2027-01-03 a Sunday.
const at = (iso) => new Date(`${iso}:00Z`);
const SUNDAY_TO_THURSDAY = [0, 1, 2, 3, 4];

describe('hours that cross midnight', () => {
  const night = { alwaysOn: false, from: '18:00', to: '02:00', days: SUNDAY_TO_THURSDAY };
  it.each([
    ['2026-12-31T19:00', true, 'Thursday evening'],
    ['2027-01-01T01:00', true, 'after midnight, still Thursday\'s shift'],
    ['2027-01-01T02:00', false, 'the shift is over'],
    ['2027-01-01T19:00', false, 'Friday evening'],
    ['2027-01-03T01:00', false, 'after midnight of Saturday, which is off'],
    ['2027-01-03T19:00', true, 'Sunday evening'],
  ])('%s: %s (%s)', (iso, expected) => {
    expect(isWorkingTime(night, 'UTC', at(iso))).toBe(expected);
  });
});

it('hours within one day keep to the days chosen', () => {
  const day = { alwaysOn: false, from: '09:00', to: '17:00', days: SUNDAY_TO_THURSDAY };
  expect(isWorkingTime(day, 'UTC', at('2026-12-31T10:00'))).toBe(true);
  expect(isWorkingTime(day, 'UTC', at('2026-12-31T08:00'))).toBe(false);
  expect(isWorkingTime(day, 'UTC', at('2027-01-01T10:00'))).toBe(false);
});
