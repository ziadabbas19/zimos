'use strict';

const db = require('../../db/models');
const { AppError } = require('../../core/errors/AppError');

/*
 * Sample products: what a new store opens with, so its first page shows the
 * merchant's trade instead of "no products yet". Shoppers see them like any
 * product, but nobody can buy one: the store does not have it, and an order
 * for it is an order the merchant can't ship.
 *
 * `page_settings.sample` is the mark (catalog/productPage.js). It falls off by
 * itself once the merchant makes the product theirs (a new name or other
 * pictures), or when they say it is for sale.
 */

const isSample = (product) => Boolean(product && product.pageSettings && product.pageSettings.sample === true);

/** 422 SAMPLE_PRODUCT when a sample is put in a cart or on an order. */
function assertNotSample(product) {
  if (isSample(product)) {
    throw new AppError('SAMPLE_PRODUCT', 'This is a sample product shown for display; it is not for sale', 422);
  }
}

// By address: jsonb gives a picture's keys back in its own order.
const pictures = (media) => (Array.isArray(media) ? media : []).map((m) => (m && typeof m === 'object' ? m.url : m)).join('\n');

/** The page settings to save with this edit of a sample: without the mark once its name or pictures are the merchant's own. */
function settingsAfterEdit(before, patch) {
  if (!isSample(before)) return patch.pageSettings;
  const renamed = patch.name !== undefined && String(patch.name).trim() !== String(before.name).trim();
  const pictured = patch.media !== undefined && pictures(patch.media) !== pictures(before.media);
  if (!renamed && !pictured) return patch.pageSettings;
  const { sample: _sample, ...rest } = patch.pageSettings || before.pageSettings;
  return rest;
}

/**
 * Removes every sample left in the store for good, and with them the
 * categories that held nothing else. A category the merchant has edited since
 * is theirs and stays, empty or not. A sample already sold in a funnel or on
 * an order stays too, and is counted in `kept`.
 */
async function removeSamples(workspaceId, req) {
  // eslint-disable-next-line global-require
  const catalogService = require('./catalogService');
  return db.sequelize.transaction(async (t) => {
    const samples = await db.Product.findAll({
      where: { workspaceId, [db.Sequelize.Op.and]: [db.sequelize.literal(require('./productPage').sampleSql('"Product"'))] },
      attributes: ['id'],
      order: [['id', 'ASC']],
      transaction: t,
    });
    const ids = samples.map((p) => p.id);
    if (ids.length === 0) return { deleted: 0, kept: 0, collections: 0 };
    const links = await db.ProductCollection.findAll({ where: { productId: ids }, attributes: ['collectionId'], transaction: t });

    let deleted = 0;
    for (const id of ids) {
      try {
        await catalogService.deleteProductPermanently(workspaceId, id, req, { transaction: t });
        deleted += 1;
      } catch (err) {
        if (!['PRODUCT_HAS_ORDERS', 'PRODUCT_IN_FUNNEL'].includes(err.code)) throw err;
      }
    }

    const held = await db.Collection.findAll({ where: { workspaceId, id: [...new Set(links.map((l) => l.collectionId))] }, transaction: t });
    let collections = 0;
    for (const collection of held) {
      const edited = new Date(collection.updatedAt).getTime() !== new Date(collection.createdAt).getTime();
      const filled = await db.ProductCollection.count({ where: { collectionId: collection.id }, transaction: t });
      const parent = await db.Collection.count({ where: { workspaceId, parentId: collection.id }, transaction: t });
      if (edited || filled || parent) continue;
      await catalogService.deleteCollection(workspaceId, collection.id, req, { transaction: t });
      collections += 1;
    }
    return { deleted, kept: ids.length - deleted, collections };
  });
}

module.exports = { isSample, assertNotSample, settingsAfterEdit, removeSamples };
