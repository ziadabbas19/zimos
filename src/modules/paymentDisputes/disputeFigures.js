'use strict';

const { rate, toNumber } = require('../analytics/analyticsService');

/**
 * The Analytics board's disputes card (analytics/board/boardReport.js): what is
 * open today, and the dispute rate of the dates picked — the amount disputed
 * of the disputes opened in them ÷ what was paid online in them, as the
 * payments reports count it (analytics/board/listReports.js PAID). Test orders
 * and test-mode payments are neither.
 *
 * `sql` is a window of reportsService.windowSql; the money is in minor units.
 */
const FIGURES = `
    WITH d AS (
           SELECT d.status, d.amount, d.opened_at
             FROM payment_disputes d JOIN orders o ON o.id = d.order_id AND NOT o.is_test
            WHERE d.workspace_id = :workspaceId),
         paid AS (
           SELECT coalesce(sum(p.amount), 0) AS amount
             FROM payments p JOIN orders o ON o.id = p.order_id AND NOT o.is_test
            WHERE p.workspace_id = :workspaceId AND p.mode IS DISTINCT FROM 'test'
              AND p.status IN ('captured', 'refunded', 'partially_refunded')
              AND coalesce(p.paid_at, p.created_at) >= :start AND coalesce(p.paid_at, p.created_at) < :end)
    SELECT (SELECT count(*) FROM d WHERE status IN ('needs_response', 'under_review')) AS open,
           (SELECT coalesce(sum(amount), 0) FROM d WHERE status IN ('needs_response', 'under_review')) AS "openAmount",
           (SELECT count(*) FROM d WHERE opened_at >= :start AND opened_at < :end) AS opened,
           (SELECT coalesce(sum(amount), 0) FROM d WHERE opened_at >= :start AND opened_at < :end) AS "disputedAmount",
           (SELECT amount FROM paid) AS "paidOnline"`;

async function read(sql) {
  const [row] = await sql.run(FIGURES);
  const [disputed, paid] = [toNumber(row.disputedAmount), toNumber(row.paidOnline)];
  return {
    open: toNumber(row.open),
    openAmount: toNumber(row.openAmount),
    opened: toNumber(row.opened),
    disputedAmount: disputed,
    paidOnline: paid,
    disputeRate: rate(disputed, paid),
  };
}

/** The card's figures, and the comparison period's rate beside them (null with no comparison). */
async function disputeFigures(now, prev) {
  const [current, before] = await Promise.all([read(now), prev ? read(prev) : null]);
  return { ...current, previous: before && { opened: before.opened, disputedAmount: before.disputedAmount, disputeRate: before.disputeRate } };
}

module.exports = { disputeFigures };
