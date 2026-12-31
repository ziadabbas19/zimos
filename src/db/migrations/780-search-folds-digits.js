'use strict';

/**
 * The search's folding (zimos_normalize_search, migration 088) also reads the
 * Arabic-Indic and Persian digits as 0-9, so "ايفون ١٥" and "ايفون 15" find
 * each other, whichever of the two the name was saved with.
 *
 * The indexes built on the function hold what its old body answered, so each
 * is rebuilt after it changes (088 says why). CONCURRENTLY: orders and
 * products keep being written. Until an index is rebuilt a name with Arabic
 * digits is not found by it; nothing else changes. No transaction, and safe to
 * run again. zimos_address_fold (migration 103) folded the digits itself
 * already: the platform blocklist's fingerprints stay as they are.
 *
 * Written with U&'' escapes, as in 088.
 */
const INDEXES = [
  'orders_order_number_trgm_idx',
  'orders_contact_name_trgm_idx',
  'orders_contact_email_trgm_idx',
  'products_name_normalized_trgm_idx',
  'users_full_name_trgm_idx',
  'workspaces_name_trgm_idx',
];

const LETTERS = ["U&'\\0623\\0625\\0622\\0671\\0629\\0649", "U&'\\0627\\0627\\0627\\0627\\0647\\064A"];
const DIGITS = [
  '\\0660\\0661\\0662\\0663\\0664\\0665\\0666\\0667\\0668\\0669\\06F0\\06F1\\06F2\\06F3\\06F4\\06F5\\06F6\\06F7\\06F8\\06F9',
  '01234567890123456789',
];

const normalizeFunction = (digits) => `
  CREATE OR REPLACE FUNCTION zimos_normalize_search(value text)
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  AS $fn$
    SELECT lower(
      translate(
        translate(coalesce(value, ''),
                  U&'\\064B\\064C\\064D\\064E\\064F\\0650\\0651\\0652\\0640', ''),
        ${LETTERS[0]}${digits ? DIGITS[0] : ''}',
        ${LETTERS[1]}${digits ? DIGITS[1] : ''}'))
  $fn$;`;

async function change(queryInterface, digits) {
  const { sequelize } = queryInterface;
  await sequelize.query(normalizeFunction(digits));
  for (const name of INDEXES) {
    const [[found]] = await sequelize.query('SELECT to_regclass($name) AS index', { bind: { name } });
    if (found.index) await sequelize.query(`REINDEX INDEX CONCURRENTLY ${name};`);
  }
}

module.exports = {
  up: (queryInterface) => change(queryInterface, true),
  down: (queryInterface) => change(queryInterface, false),
};
