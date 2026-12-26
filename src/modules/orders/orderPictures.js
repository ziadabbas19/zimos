'use strict';

const Joi = require('joi');
const { QueryTypes } = require('sequelize');
const db = require('../../db/models');

/**
 * GET /workspaces/:ws/orders/pictures?ids=… — the picture of each product on
 * the page of orders the merchant is looking at, so the list can show what
 * was ordered as it looks, the way the Sharks panel does.
 *
 * Apart from the list itself: the list's orders (hydrateOrders) are also the
 * export's and the public API's, and none of them needs pictures. Read
 * through the store's own orders, so another store's order names nothing.
 * The product's first picture now, not at the time of the order: a line
 * keeps no picture of its own. A product since deleted has none.
 */

const MAX_IDS = 100;

const firstImage = (media) => {
  const first = (Array.isArray(media) ? media : []).find((m) => m && typeof m.url === 'string' && m.url);
  return first ? first.url : null;
};

/** { [productId]: url } for the products on the store's orders among `orderIds`. */
async function forOrders(workspaceId, orderIds) {
  const ids = [...new Set(orderIds)].slice(0, MAX_IDS);
  if (!ids.length) return {};
  const rows = await db.sequelize.query(
    `SELECT DISTINCT p.id, p.media
       FROM orders o
       JOIN order_items i ON i.order_id = o.id
       JOIN products p ON p.id = i.product_id AND p.workspace_id = o.workspace_id
      WHERE o.workspace_id = $workspaceId AND o.id = ANY($ids::uuid[])`,
    { bind: { workspaceId, ids }, type: QueryTypes.SELECT }
  );
  const out = {};
  for (const r of rows) {
    const url = firstImage(r.media);
    if (url) out[r.id] = url;
  }
  return out;
}

const schema = {
  params: Joi.object({ workspaceId: Joi.string().uuid().required() }),
  query: Joi.object({
    // Comma separated, one page of the orders list at most.
    ids: Joi.string()
      .pattern(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,99}$/i)
      .required(),
  }),
};

async function handler(req, res, next) {
  try {
    res.json({ pictures: await forOrders(req.tenant.workspaceId, String(req.query.ids).split(',')) });
  } catch (err) {
    next(err);
  }
}

module.exports = { forOrders, schema, handler };
