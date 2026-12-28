'use strict';

const db = require('../../../db/models');
const logger = require('../../../core/utils/logger');
const queue = require('../../../core/queue');
const mediaService = require('../../media/mediaService');
const remoteImage = require('../../media/remoteImage');

/**
 * Copies an imported product's pictures into the store's own media library.
 * An import keeps the addresses it was given, so the pictures stayed on the
 * old site and would go with it. One `io` job a product, after the import: the
 * product sells meanwhile with the pictures where they are, and one that
 * cannot be read keeps its old address.
 */

// At most this many pictures copied a product (a product test's gallery holds 20): an import
// of 2000 products is 2000 jobs, and each picture is a download of up to MAX_BYTES and a re-encode.
const MAX_COPIED = 20;

// A video is not a picture to copy: a pasted one is the address of its player.
const isPicture = (item) => Boolean(item) && (!item.mimeType || String(item.mimeType).startsWith('image/'));
const remoteUrls = (media) =>
  [...new Set((Array.isArray(media) ? media : []).filter(isPicture).map((item) => item.url).filter(remoteImage.isRemoteImage))].slice(0, MAX_COPIED);

async function queueCopy(product, userId) {
  if (remoteUrls(product.media).length === 0) return;
  const { id: productId, workspaceId } = product;
  await queue
    .add('io', 'catalog.copy_images', { workspaceId, productId, userId }, { workspaceId, dedupeKey: `copy-images:${productId}` })
    .catch((err) => logger.warn('Could not queue copying the pictures of a product', { productId, error: err.message }));
}

/** Returns how many pictures were copied and how many stayed where they are. Safe to run twice. */
async function copyImages({ workspaceId, productId, userId }) {
  const product = await db.Product.findOne({ where: { id: productId, workspaceId } });
  if (!product) return { copied: 0, left: 0 };
  const req = { user: { id: userId }, ip: null, headers: {} };
  const copies = new Map();
  const urls = remoteUrls(product.media);
  for (const url of urls) {
    try {
      const buffer = await remoteImage.fetchRemoteImage(url, mediaService.MAX_BYTES);
      // Pictures only: a page or a video behind the address stays where it is.
      if (!mediaService.detectImage(buffer)) throw new Error('not a picture');
      copies.set(url, (await mediaService.storeImage(workspaceId, { buffer, size: buffer.length }, req)).url);
    } catch (err) {
      logger.warn(`Product picture not copied: ${err.message}`, { workspaceId, productId });
    }
  }
  if (copies.size > 0) {
    // Read again under a lock: the merchant may have changed the pictures meanwhile.
    await db.sequelize.transaction(async (transaction) => {
      const fresh = await db.Product.findOne({ where: { id: productId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
      if (fresh) await fresh.update({ media: fresh.media.map((item) => (item && copies.has(item.url) ? { ...item, url: copies.get(item.url) } : item)) }, { transaction });
    });
  }
  return { copied: copies.size, left: urls.length - copies.size };
}

module.exports = { MAX_COPIED, queueCopy, copyImages, remoteUrls };
