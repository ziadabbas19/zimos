'use strict';

const { toWorkspaceSlug } = require('../../src/core/utils/workspaceSlug');

describe('the address a store gets from its name', () => {
  it('writes an Arabic name in Latin letters', () => {
    expect(toWorkspaceSlug('متجر سارة 713')).toBe('mtgr-sara-713');
    expect(toWorkspaceSlug('بيت العسل')).toBe('byt-al3sl');
  });

  it('leaves a Latin name as it was, and still has a name for symbols only', () => {
    expect(toWorkspaceSlug('Nile Store')).toBe('nile-store');
    expect(toWorkspaceSlug('★★★')).toBe('shop');
  });
});
