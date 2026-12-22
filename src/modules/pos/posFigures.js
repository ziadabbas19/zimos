'use strict';

const { toNumber } = require('../analytics/analyticsService');

/**
 * The Analytics board's till card (analytics/board/boardReport.js): what was
 * sold through the till in the dates picked, and in the comparison period.
 * The orders are the sales reportsService counts (its ORDERS: no test order,
 * none unpaid) that still stand, rung up at the till (source 'pos').
 *
 * `sql` is a window of reportsService.windowSql; the money is in minor units.
 */
const FIGURES = `
    WITH ord AS (ORDERS)
    SELECT count(*) AS orders, coalesce(sum(ord.total), 0) AS sales,
           coalesce(sum((SELECT sum(i.quantity) FROM order_items i WHERE i.order_id = ord.id)), 0) AS units
      FROM ord JOIN orders o ON o.id = ord.id AND o.source = 'pos'
     WHERE ord.live`;

async function read(sql) {
  const [row] = await sql.run(FIGURES.replace('ORDERS', sql.ORDERS));
  const [orders, sales] = [toNumber(row.orders), toNumber(row.sales)];
  return { sales, orders, units: toNumber(row.units), averageSale: orders ? Math.round(sales / orders) : null };
}

/** The card's figures, with the comparison period's beside them (null with no comparison). */
async function posFigures(now, prev) {
  const [current, before] = await Promise.all([read(now), prev ? read(prev) : null]);
  return { ...current, previous: before && { sales: before.sales, orders: before.orders, units: before.units } };
}

module.exports = { posFigures };
