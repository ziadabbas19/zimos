'use strict';

const db = require('../../db/models');
const logger = require('../../core/utils/logger');
const { getStorage } = require('./storage');
const { makeThumbnail } = require('./imageProcessing');

/**
 * The small copies behind the media library's tiles: `<file>.thumb.webp`
 * beside the picture, made when it is uploaded. Pictures from before that get
 * theirs in an `io` job the first time the library lists them. A picture that
 * cannot have one (an icon, a GIF, a file that no longer reads) points at
 * itself, so it is never tried again.
 */

const BATCH = 100;

/** The thumbnail columns of one picture. Never throws: a tile without a small copy draws the original. */
async function thumbnailFor({ workspaceId, url, path, mimeType }, buffer) {
  try {
    const small = buffer && (await makeThumbnail(buffer, mimeType));
    if (small) {
      const name = String(path).split('/').pop().replace(/\.[a-z0-9]+$/i, '');
      const stored = await getStorage().put({ workspaceId, filename: `${name}.thumb.webp`, buffer: small, contentType: 'image/webp' });
      return { thumbnailUrl: stored.url, thumbnailPath: stored.path };
    }
  } catch (err) {
    logger.warn(`media thumbnail: none made for "${path}": ${err.message}`, { workspaceId });
  }
  return { thumbnailUrl: url, thumbnailPath: null };
}

/** The `io` job: one batch of a store's older pictures, newest first. Safe to run twice. */
async function makeMissing(workspaceId) {
  const rows = await db.MediaAsset.findAll({
    where: { workspaceId, thumbnailUrl: null, mimeType: { [db.Sequelize.Op.like]: 'image/%' } },
    order: [['createdAt', 'DESC']],
    limit: BATCH,
  });
  for (const row of rows) {
    // Throws while storage is unreachable: that is not a picture without a small copy, and the next visit tries again.
    const object = await getStorage().get(row.path);
    await row.update(await thumbnailFor(row, object && object.buffer));
  }
}

module.exports = { thumbnailFor, makeMissing };
