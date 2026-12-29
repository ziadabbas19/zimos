'use strict';

// The address a new funnel gets from its name; which addresses are taken is stubbed.
const db = require('../../src/db/models');
const { ensureUniqueSubdomain } = require('../../src/modules/funnels/funnelsService');

const taken = new Set();

describe("a new funnel's address", () => {
  beforeEach(() => {
    taken.clear();
    jest.spyOn(db.Funnel, 'findOne').mockImplementation(async ({ where }) => (taken.has(where.subdomain) ? { id: 'taken' } : null));
  });
  afterEach(() => jest.restoreAllMocks());

  it('comes from a name written in Latin letters', async () => {
    expect(await ensureUniqueSubdomain('Chambray Dot Shirt')).toBe('chambray-dot-shirt');
    expect(await ensureUniqueSubdomain('T1')).toBe('t1-funnel');
  });

  it('is a plain numbered "funnel" for a name with none', async () => {
    expect(await ensureUniqueSubdomain('كارديجان تريكو أحمر')).toBe('funnel');
    taken.add('funnel').add('funnel-2');
    expect(await ensureUniqueSubdomain('كارديجان تريكو أحمر')).toBe('funnel-3');
  });
});
