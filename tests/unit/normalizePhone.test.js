'use strict';

const { normalizePhone } = require('../../src/core/utils/phone');

describe('normalizePhone', () => {
  it.each([
    ['٠١٠١٢٣٤٥٦٧٨', '201012345678'],
    ['۰۱۰ ۱۲۳۴ ۵۶۷۸', '201012345678'],
    ['+٢٠١٠١٢٣٤٥٦٧٨', '201012345678'],
    ['01012345678', '201012345678'],
  ])('reads %s', (typed, saved) => {
    expect(normalizePhone(typed, '20')).toBe(saved);
  });

  it('still refuses what is too short to be a phone', () => {
    expect(normalizePhone('١٢٣', '20')).toBeNull();
    expect(normalizePhone('abc', '20')).toBeNull();
  });
});
