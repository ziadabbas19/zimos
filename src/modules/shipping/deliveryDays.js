'use strict';

const { QueryTypes } = require('sequelize');
const db = require('../../db/models');

/**
 * How long delivery takes, for the product page: the days written on the
 * store's active shipping rates, from the fastest to the slowest. A rate with
 * one end written counts with that one. Null while no rate says.
 */
async function publicDays(workspaceId) {
  const [row] = await db.sequelize.query(
    `SELECT MIN(COALESCE(r.estimated_delivery_min_days, r.estimated_delivery_max_days))::int AS min,
            MAX(COALESCE(r.estimated_delivery_max_days, r.estimated_delivery_min_days))::int AS max
       FROM shipping_rates r
       JOIN shipping_zones z ON z.id = r.zone_id AND z.is_active
      WHERE r.workspace_id = :workspaceId AND r.is_active
        AND COALESCE(r.estimated_delivery_min_days, r.estimated_delivery_max_days) IS NOT NULL`,
    { replacements: { workspaceId }, type: QueryTypes.SELECT }
  );
  // "0 days" is a same-day store: said as one day.
  return row && row.max !== null ? { min: Math.max(1, row.min), max: Math.max(1, row.max) } : null;
}

module.exports = { publicDays };
