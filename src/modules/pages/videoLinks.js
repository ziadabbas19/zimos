'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { videoLinkLimiter } = require('../../core/middleware/rateLimiters');
const { requirePermission } = require('../../core/middleware/rbac');
const { PERMISSIONS } = require('../../core/security/permissions');
const { AppError } = require('../../core/errors/AppError');
const { parseVideoSource } = require('./videoEmbed');

/*
 * The links the phone apps share (facebook.com/share/r/…, fb.watch/…,
 * instagram.com/share/…, vm.tiktok.com/…) hold a code of their own, not the
 * video's: no player opens them. Where one leads is asked here, for the
 * merchant pasting it, and only the video's own address is stored.
 *
 * Only these hosts are ever asked, by https on their own port, every hop of
 * the way: a link can't be used to reach anything else from our server. The
 * page itself is not read, only where it sends the browser.
 */

const HOSTS = ['facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.watch', 'instagram.com', 'tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'];
const MAX_HOPS = 5;
const TIMEOUT_MS = 6000;

const hostOf = (url) => url.hostname.toLowerCase().replace(/^www\./, '');
const allowed = (url) => url.protocol === 'https:' && !url.port && !url.username && !url.password && HOSTS.includes(hostOf(url));

/** A link that only leads to the video. */
function isShareLink(url) {
  const host = hostOf(url);
  const [first] = url.pathname.split('/').filter(Boolean);
  if (host === 'fb.watch' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com') return true;
  return first === 'share' || (host === 'tiktok.com' && first === 't');
}

function readUrl(value, base) {
  try {
    return new URL(value, base);
  } catch (err) {
    return null;
  }
}

/** The video a share link leads to, read as any pasted link ({ ok, provider, src, id }), or null. */
async function followShareLink(link, { fetchImpl = fetch } = {}) {
  let url = readUrl(/^[a-z][a-z0-9+.-]*:/i.test(link) ? link : `https://${link}`);
  if (url && url.protocol === 'http:') url.protocol = 'https:';
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; url && allowed(url) && hop <= MAX_HOPS; hop += 1) {
    if (!isShareLink(url)) {
      const video = parseVideoSource(url.toString());
      return video.ok && video.kind === 'iframe' ? video : null;
    }
    const res = await fetchImpl(url.toString(), { redirect: 'manual', signal, headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; ZimosLinkReader/1.0)' } });
    if (res.body && typeof res.body.cancel === 'function') await res.body.cancel().catch(() => {});
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    url = next ? readUrl(next, url) : null;
  }
  return null;
}

// Mounted at /api/v1/workspaces/:workspaceId/video-link, for whoever edits the store's pages
// (pagesRoutes): nothing of the store is read or changed, but each call asks another site.
const router = Router({ mergeParams: true });
router.use(authenticate, resolveTenant);
router.get(
  '/',
  requirePermission(PERMISSIONS.WEBSITE_EDIT),
  videoLinkLimiter,
  validate({ params: Joi.object({ workspaceId: Joi.string().uuid().required() }), query: Joi.object({ url: Joi.string().trim().min(5).max(1000).required() }) }),
  asyncHandler(async (req, res) => {
    const video = await followShareLink(req.query.url).catch(() => null);
    if (!video) throw new AppError('VIDEO_LINK_UNREADABLE', 'This link could not be opened: open the video and copy its full address', 422);
    res.json({ video: { provider: video.provider, url: video.src } });
  })
);

module.exports = { router, followShareLink, isShareLink };
