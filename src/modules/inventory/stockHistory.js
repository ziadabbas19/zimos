'use strict';

const Joi = require('joi');
const { QueryTypes } = require('sequelize');
const db = require('../../db/models');

/**
 * GET /workspaces/:workspaceId/inventory/products/:productId/history — every
 * change to a product's stock, newest first: what inventory_movements has
 * recorded since migration 024 and no screen showed (the Sharks panel's
 * "stock history"). One row per movement: its variant, how much came in or
 * went out (`quantityDelta`) and how much was set aside for an order
 * (`reservedDelta`), why, the order it was for (its number, when the
 * movement points at one of this store's orders) and who did it.
 *
 * Paged by position (`offset`, `nextOffset` null on the last page), not by
 * time: an import writes many rows in the same millisecond. The page is
 * taken first, then its orders are read by their id: matched as text, every
 * page read all the store's orders.
 */
const MAX = 100;
const UUID = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

const schema = {
  params: Joi.object({ workspaceId: Joi.string().uuid().required(), productId: Joi.string().uuid().required() }),
  query: Joi.object({
    offset: Joi.number().integer().min(0).max(100000).default(0),
    limit: Joi.number().integer().min(1).max(MAX).default(50),
  }),
};

async function history(workspaceId, productId, { offset = 0, limit = 50 } = {}) {
  const rows = await db.sequelize.query(
    `WITH page AS MATERIALIZED (
       SELECT m.*, v.option_values, v.sku
         FROM inventory_movements m
         JOIN product_variants v ON v.id = m.variant_id AND v.workspace_id = m.workspace_id
        WHERE m.workspace_id = $workspaceId AND v.product_id = $productId
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $take OFFSET $offset
     )
     SELECT m.id, m.type, m.quantity_delta AS "quantityDelta", m.reserved_delta AS "reservedDelta",
            m.reason, m.reference_type AS "referenceType", m.created_at AS "createdAt",
            m.variant_id AS "variantId", m.option_values AS "optionValues", m.sku,
            o.id AS "orderId", o.order_number AS "orderNumber",
            u.full_name AS "actorName"
       FROM page m
       -- Only this store's own orders: reference_id is free text, never trusted across stores.
       LEFT JOIN orders o ON o.workspace_id = m.workspace_id
             AND o.id = CASE WHEN m.reference_type LIKE 'order%' AND m.reference_id ~* $uuid THEN m.reference_id::uuid END
       LEFT JOIN users u ON u.id = m.actor_user_id
      ORDER BY m.created_at DESC, m.id DESC`,
    { bind: { workspaceId, productId, take: limit + 1, offset, uuid: UUID }, type: QueryTypes.SELECT }
  );
  const more = rows.length > limit;
  const movements = more ? rows.slice(0, limit) : rows;
  return { movements, nextOffset: more ? offset + limit : null };
}

async function handler(req, res, next) {
  try {
    res.json(await history(req.tenant.workspaceId, req.params.productId, req.query));
  } catch (err) {
    next(err);
  }
}

module.exports = { history, schema, handler };
