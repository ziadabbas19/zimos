'use strict';

/**
 * Lists the automation rules that hold a minimum order total, with the store,
 * the rule's name and the minimum in money, then exits. Read-only: it never
 * writes a row.
 *
 *   node scripts/list-automation-minimums.js
 *
 * The rule editor used to save the amount typed as it was, while the server
 * reads it in hundredths: "500" was kept as 5.00, and as 0.05 after a second
 * save. Which rules were meant so cannot be told from the row, so nothing is
 * corrected here: the owner reads the list and opens the ones that are too low.
 */

const { QueryTypes } = require('sequelize');
const db = require('../src/db/models');

/** One row a rule, the smallest minimum first: those are the likeliest to be wrong. `minimum` is in money. */
async function list() {
  const rows = await db.sequelize.query(
    `SELECT w.name AS store, w.slug, r.id, r.name AS rule, r.trigger, r.is_active AS active, w.default_currency AS currency,
            r.conditions->>'minTotalAmount' AS amount, r.updated_at AS "updatedAt"
       FROM automation_rules r
       JOIN workspaces w ON w.id = r.workspace_id
      WHERE jsonb_typeof(r.conditions) = 'object'
        AND r.conditions->>'minTotalAmount' IS NOT NULL`,
    { type: QueryTypes.SELECT }
  );
  return rows
    .map(({ amount, ...row }) => ({ ...row, minimum: Number(amount) / 100 }))
    .filter((row) => row.minimum > 0)
    .sort((a, b) => a.minimum - b.minimum);
}

async function main() {
  const rules = await list();
  for (const r of rules) {
    console.log(
      `${r.store} (${r.slug}) | ${r.rule} | ${r.trigger} | ${r.active ? 'on' : 'off'} | at least ${r.minimum.toFixed(2)} ${r.currency} | last changed ${new Date(r.updatedAt).toISOString().slice(0, 10)}`
    );
  }
  console.log(`${rules.length} rule(s) hold a minimum order total.`);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(`Could not list the rules: ${err.message}`);
      process.exitCode = 1;
    })
    .finally(() => db.sequelize.close());
}

module.exports = { list };
