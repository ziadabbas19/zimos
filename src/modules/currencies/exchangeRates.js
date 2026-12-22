'use strict';

const db = require('../../db/models');
const { NotFoundError, ValidationError } = require('../../core/errors/AppError');

/**
 * The store's own exchange rates, for reading its analytics in another
 * currency (STORE_FEATURES report_currencies). The merchant writes each one;
 * nothing fetches a rate from outside: the rate their books use is the one
 * they chose, and a figure that moved overnight by itself would not match them.
 *
 * A rate is how many units of the store's currency one unit of the other is
 * worth ("1 USD = 50 EGP" is USD at 50). It divides what a report shows and is
 * written on no order (currencies/baseAmounts.js): the amounts stay the store's.
 *
 * A rate belongs to the currency the store had when it was written. After the
 * store changes its currency the row is kept but not listed, so no report
 * divides SAR by a rate written against EGP.
 */
const MAX_PER_STORE = 50;

/** ISO 4217 as the runtime knows it. */
const ISO_CODES = new Set(Intl.supportedValuesOf('currency'));

/**
 * Every report counts in hundredths of the store's currency, so a currency read
 * in hundredths too keeps that count (USD, SAR), and one with none or with
 * thousandths (JPY, KWD) would need every figure moved by a power of ten.
 * Those are refused rather than shown a hundred times off.
 */
const inHundredths = (code) => new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits === 2;

/** Whether `code` may carry a rate at all (the store's own is checked against its currency). */
const isRateCurrency = (code) => ISO_CODES.has(code) && inHundredths(code);

const present = (row) => ({
  currency: row.currency,
  rate: Number(row.rate),
  setAt: row.updatedAt,
  setBy: row.setBy ? { id: row.setBy.id, name: row.setBy.fullName } : null,
});

async function baseOf(workspaceId) {
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'defaultCurrency'] });
  if (!workspace) throw new NotFoundError('Workspace');
  return workspace.defaultCurrency;
}

const withSetter = [{ model: db.User, as: 'setBy', attributes: ['id', 'fullName'] }];

/** `{ base, rates }`: the store's currency and each rate written against it, by code. */
async function listRates(workspaceId) {
  const base = await baseOf(workspaceId);
  const rows = await db.StoreExchangeRate.findAll({
    where: { workspaceId, baseCurrency: base },
    include: withSetter,
    order: [['currency', 'ASC']],
  });
  return { base, rates: rows.filter((row) => row.currency !== base).map(present) };
}

const findRow = (workspaceId, currency) => db.StoreExchangeRate.findOne({ where: { workspaceId, currency }, include: withSetter });

/** Writes the rate of `currency` against the store's currency now; `{ before, after }`, before null when it is new. */
async function setRate(workspaceId, userId, currency, rate) {
  const base = await baseOf(workspaceId);
  if (currency === base) throw new ValidationError([{ field: 'currency', message: 'The store already counts in this currency' }]);
  let row = await findRow(workspaceId, currency);
  // A row of the store's former currency is no rate of this one: it is written over as new.
  const before = row && row.baseCurrency === base ? present(row) : null;
  if (row) {
    await row.update({ rate, baseCurrency: base, setByUserId: userId });
  } else {
    if ((await db.StoreExchangeRate.count({ where: { workspaceId } })) >= MAX_PER_STORE) {
      throw new ValidationError([{ field: 'currency', message: `A store may keep ${MAX_PER_STORE} rates` }]);
    }
    try {
      await db.StoreExchangeRate.create({ workspaceId, currency, baseCurrency: base, rate, setByUserId: userId });
    } catch (err) {
      // Two people saved the same new currency at once: the later one writes over it.
      if (!(err instanceof db.Sequelize.UniqueConstraintError)) throw err;
      await db.StoreExchangeRate.update({ rate, baseCurrency: base, setByUserId: userId }, { where: { workspaceId, currency } });
    }
  }
  row = await findRow(workspaceId, currency);
  return { before, after: present(row) };
}

/** Takes the rate away; a report read in it goes back to the store's currency. */
async function removeRate(workspaceId, currency) {
  const row = await findRow(workspaceId, currency);
  if (!row) throw new NotFoundError('Exchange rate');
  await row.destroy();
  return present(row);
}

module.exports = { MAX_PER_STORE, isRateCurrency, listRates, setRate, removeRate };
