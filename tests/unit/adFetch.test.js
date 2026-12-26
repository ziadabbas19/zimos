'use strict';

// An ad platform that never answers must not hold the queue's place: every provider calls through adFetch.

const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '../../src/modules/marketing/pixelProviders');
const { adFetch } = require(path.join(dir, 'adFetch'));

afterEach(() => jest.restoreAllMocks());

it('gives up in time and says so', async () => {
  const fetched = jest.spyOn(global, 'fetch').mockImplementation(async (url, { signal }) => {
    expect(signal).toBeInstanceOf(AbortSignal);
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  });
  await expect(adFetch('https://ads.example', { method: 'POST' })).rejects.toThrow('timed out');
  expect(fetched).toHaveBeenCalledWith('https://ads.example', expect.objectContaining({ method: 'POST' }));
});

it('any other failure is said as it was', async () => {
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
  await expect(adFetch('https://ads.example', {})).rejects.toThrow('getaddrinfo ENOTFOUND');
});

it('no provider calls a platform without it', () => {
  const bare = fs.readdirSync(dir).filter((file) => file !== 'adFetch.js' && /[^d]fetch\(/i.test(fs.readFileSync(path.join(dir, file), 'utf8').replace(/adFetch\(/g, '')));
  expect(bare).toEqual([]);
});
