'use strict';

// Share links (pages/videoLinks.js): followed to the video's own address,
// only over the video hosts, and never past a handful of hops.

const { followShareLink } = require('../../src/modules/pages/videoLinks');

const site = (map) => jest.fn(async (url) => ({ status: map[url] ? 302 : 200, headers: { get: () => map[url] || null } }));

describe('share links', () => {
  it.each([
    ['https://www.facebook.com/share/r/1AbCdEf/', 'https://www.facebook.com/reel/1234567890123/?rdid=x', 'facebook', 'https://www.facebook.com/plugins/video.php?href=https%3A%2F%2Fwww.facebook.com%2Freel%2F1234567890123%2F&show_text=false'],
    ['https://www.instagram.com/share/reel/BAabc123', 'https://www.instagram.com/reel/Cabc12345/?igsh=x', 'instagram', 'https://www.instagram.com/reel/Cabc12345/embed/'],
    ['https://vm.tiktok.com/ZMabc123/', 'https://www.tiktok.com/@shop/video/7234567890123456789?_r=1', 'tiktok', 'https://www.tiktok.com/player/v1/7234567890123456789'],
  ])('follows %s', async (link, to, provider, src) => {
    const fetchImpl = site({ [link]: to });
    expect(await followShareLink(link, { fetchImpl })).toMatchObject({ ok: true, provider, src });
    // The video's own page is never asked for.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['http://169.254.169.254/latest/meta-data'],
    ['https://evil.example/share/r/1'],
    ['https://facebook.com.evil.example/share/r/1'],
    ['https://www.facebook.com:8443/share/r/1'],
    ['https://user:pass@www.facebook.com/share/r/1'],
    ['file:///etc/passwd'],
  ])('asks nothing of %s', async (link) => {
    const fetchImpl = site({});
    expect(await followShareLink(link, { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stops where a hop leaves the video hosts, leads nowhere, or turns in a circle', async () => {
    const link = 'https://www.facebook.com/share/r/1AbCdEf/';
    const away = site({ [link]: 'http://127.0.0.1:6379/' });
    expect(await followShareLink(link, { fetchImpl: away })).toBeNull();
    expect(away).toHaveBeenCalledTimes(1);
    expect(await followShareLink(link, { fetchImpl: site({}) })).toBeNull();
    expect(await followShareLink(link, { fetchImpl: site({ [link]: 'https://www.facebook.com/login/?next=x' }) })).toBeNull();
    const circle = site({ [link]: link });
    expect(await followShareLink(link, { fetchImpl: circle })).toBeNull();
    expect(circle.mock.calls.length).toBeLessThan(8);
  });
});
