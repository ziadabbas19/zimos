'use strict';

/**
 * Loads closed orders from before Zimos into customer_history (migration
 * 769), which risk/deliveryOdds.js reads.
 *
 *   node scripts/import-customer-history.js history.csv
 *
 * The file is the table's own shape, one order a line, with a header:
 *
 *   source,order_code,phone_hash,outcome,reason,city,ordered_at
 *
 * phone_hash is already the fingerprint (deliveryOdds.historyHash), never a
 * number, so the file carries no phone, name or address. The Sharks tool
 * that reads a shop's Excel export (SHARKS-Repair/tools/customer-history)
 * writes the same rows, and its customer_history table exports to this file
 * as it is. outcome: 1 delivered, 2 returned, 3 cancelled, 0 not the
 * customer's doing.
 *
 * Runs against whatever database src/config/env resolves. A source's order
 * already loaded is skipped, so running it twice adds nothing.
 */

const fs = require('fs');
const readline = require('readline');
const db = require('../src/db/models');

const CHUNK = 1000;
const HEADER = ['source', 'order_code', 'phone_hash', 'outcome', 'reason', 'city', 'ordered_at'];

/** One CSV line; quotes may wrap a field and "" is a quote inside one. */
function cells(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const blank = (v) => (v === '' || v === 'NULL' || v === '\\N' ? null : v);

/** A line as a row, or why it was refused. */
function rowOf(values) {
  const [source, orderCode, phoneHash, outcome, reason, city, orderedAt] = values.map((v) => (v || '').trim());
  if (!source || !orderCode) return { error: 'no source or order code' };
  if (!/^[0-9a-f]{32}$/.test(phoneHash)) return { error: 'phone_hash is not a fingerprint' };
  if (!['0', '1', '2', '3'].includes(outcome)) return { error: 'outcome is not 0-3' };
  const date = blank(orderedAt);
  return {
    row: {
      source: source.slice(0, 60),
      order_code: orderCode.slice(0, 60),
      phone_hash: phoneHash,
      outcome: Number(outcome),
      reason: blank(reason) && reason.slice(0, 80),
      city: blank(city) && city.slice(0, 60),
      ordered_at: date && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null,
    },
  };
}

async function insert(rows) {
  if (!rows.length) return 0;
  const cols = HEADER;
  const values = rows.map((_, i) => `(${cols.map((__, j) => `$${i * cols.length + j + 1}`).join(', ')})`).join(', ');
  const [, meta] = await db.sequelize.query(
    `INSERT INTO customer_history (${cols.join(', ')}) VALUES ${values}
     ON CONFLICT (source, order_code) DO NOTHING`,
    { bind: rows.flatMap((r) => cols.map((c) => r[c])) }
  );
  // Postgres answers an INSERT with the number of rows it made.
  if (typeof meta === 'number') return meta;
  return meta && typeof meta.rowCount === 'number' ? meta.rowCount : 0;
}

async function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) {
    console.error('Usage: node scripts/import-customer-history.js <history.csv>');
    process.exitCode = 1;
    return;
  }
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let first = true;
  let read = 0;
  let added = 0;
  let refused = 0;
  let batch = [];
  for await (const raw of lines) {
    const line = raw.replace(/^\uFEFF/, '');
    if (!line.trim()) continue;
    if (first) {
      first = false;
      if (cells(line)[0].trim() !== 'source') {
        console.error(`The first line must name the columns: ${HEADER.join(',')}`);
        process.exitCode = 1;
        return;
      }
      continue;
    }
    read += 1;
    const { row, error } = rowOf(cells(line));
    if (error) {
      refused += 1;
      if (refused <= 5) console.warn(`line ${read + 1}: ${error}`);
      continue;
    }
    batch.push(row);
    if (batch.length === CHUNK) {
      added += await insert(batch);
      batch = [];
    }
  }
  added += await insert(batch);
  console.log(`${read} orders read, ${added} added, ${read - added - refused} already there, ${refused} refused.`);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => db.sequelize.close());
}

module.exports = { cells, rowOf };
