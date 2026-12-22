'use strict';

const { Op } = require('sequelize');
const db = require('../../db/models');
const { AppError, NotFoundError, ValidationError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const inventoryService = require('../inventory/inventoryService');
const { defaultOf } = require('./locationStock');
const { ensureDefault, findLocation } = require('./locationService');

/*
 * Transfers: units moved from one location to another.
 *
 *   draft       what is planned; reserves nothing, can be changed or cancelled.
 *   in_transit  sent: the units left the source (its location_stock rows, or
 *               the default's free units) and count as in transit, so the
 *               default does not gain them back.
 *   received    what arrived is in the destination. Sent but not received is
 *               lost: it stays on the line, and is taken off the variant's
 *               total (an 'adjustment' movement naming the transfer). Left
 *               uncounted, the default would hold units nobody has and the
 *               store would sell them.
 *
 * Sending and receiving never change a variant's total; only the lost units
 * do. Every step locks the transfer row, then its locations, then its
 * variants in id order (locationStock.js), so two sends from one location
 * cannot both take its last units.
 */

const TRANSFER_REFERENCE = 'stock_transfer';

async function lockTransfer(workspaceId, transferId, transaction) {
  const transfer = await db.StockTransfer.findOne({ where: { id: transferId, workspaceId }, transaction, lock: transaction.LOCK.UPDATE });
  if (!transfer) throw new NotFoundError('Stock transfer');
  return transfer;
}

const notDraft = () => new AppError('TRANSFER_NOT_DRAFT', 'Only a draft transfer can be changed, sent or cancelled', 409);

/** Both ends, open and different; read FOR SHARE so neither is archived meanwhile. */
async function endsOf(workspaceId, fromLocationId, toLocationId, transaction) {
  if (fromLocationId === toLocationId) {
    throw new ValidationError([{ field: 'toLocationId', message: 'Pick a location other than the one the units leave' }]);
  }
  const ids = [fromLocationId, toLocationId].sort();
  const found = new Map();
  for (const id of ids) found.set(id, await findLocation(workspaceId, id, transaction, transaction.LOCK.SHARE));
  const from = found.get(fromLocationId);
  const to = found.get(toLocationId);
  if (from.archivedAt || to.archivedAt) throw new AppError('LOCATION_ARCHIVED', 'This location is archived', 409);
  return { from, to };
}

/** The lines as rows to store: every variant of this store, its name and options as they are now. */
async function linesOf(workspaceId, items, transaction) {
  const variants = await db.ProductVariant.findAll({
    where: { workspaceId, id: items.map((i) => i.variantId) },
    include: [{ model: db.Product, as: 'product', attributes: ['id', 'name'] }],
    transaction,
  });
  const byId = new Map(variants.map((v) => [v.id, v]));
  const missing = items.filter((i) => !byId.has(i.variantId));
  if (missing.length) {
    throw new ValidationError(missing.map((i) => ({ field: 'items.variantId', message: 'Not a variant of this store', variantId: i.variantId })));
  }
  return items.map((i) => {
    const v = byId.get(i.variantId);
    return { variantId: v.id, ...snapshot(v), quantitySent: i.quantity };
  });
}

const snapshot = (v) => ({ productId: v.productId, productName: v.product ? v.product.name : null, sku: v.sku, optionValues: v.optionValues || {} });

/** What `location` can let go of now, per locked variant. */
async function freeAt(location, variants, transaction) {
  const free = new Map();
  if (location.isDefault) {
    for (const v of variants) free.set(v.id, (await defaultOf(v, transaction)).free);
    return free;
  }
  const rows = await db.LocationStock.findAll({
    where: { locationId: location.id, variantId: variants.map((v) => v.id) },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  for (const v of variants) free.set(v.id, 0);
  for (const r of rows) free.set(r.variantId, r.quantity);
  return free;
}

async function lockVariants(workspaceId, ids, transaction) {
  const locked = [];
  for (const id of [...new Set(ids)].sort()) locked.push(await inventoryService.lockVariant(id, workspaceId, transaction));
  return locked;
}

/** Adds `delta` to a variant's units at a location other than the default. */
async function addAt(workspaceId, locationId, variantId, delta, transaction) {
  const row = await db.LocationStock.findOne({ where: { locationId, variantId }, transaction, lock: transaction.LOCK.UPDATE });
  const quantity = (row ? row.quantity : 0) + delta;
  if (quantity < 0) throw new AppError('INSUFFICIENT_STOCK_AT_LOCATION', 'The location does not hold these units', 409);
  if (quantity === 0 && row) await row.destroy({ transaction });
  else if (row) await row.update({ quantity }, { transaction });
  else if (quantity > 0) await db.LocationStock.create({ workspaceId, locationId, variantId, quantity }, { transaction });
}

// ------------------------------------------------------------------ reading

async function namesOf(ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (wanted.length === 0) return new Map();
  const users = await db.User.findAll({ where: { id: wanted }, attributes: ['id', 'fullName'] });
  return new Map(users.map((u) => [u.id, { id: u.id, name: u.fullName }]));
}

const end = (l) => (l ? { id: l.id, name: l.name, isDefault: l.isDefault } : null);
const lostOf = (item) => (item.quantityReceived === null ? null : item.quantitySent - item.quantityReceived);

function summary(t, people) {
  const items = t.items || [];
  const received = t.status === 'received';
  const sum = (f) => items.reduce((total, i) => total + f(i), 0);
  return {
    id: t.id,
    number: t.number,
    status: t.status,
    from: end(t.fromLocation),
    to: end(t.toLocation),
    note: t.note,
    lines: items.length,
    // A draft's `sent` is what it plans to send.
    units: {
      sent: sum((i) => i.quantitySent),
      received: received ? sum((i) => i.quantityReceived || 0) : 0,
      lost: received ? sum((i) => lostOf(i) || 0) : 0,
    },
    createdAt: t.createdAt,
    sentAt: t.sentAt,
    receivedAt: t.receivedAt,
    cancelledAt: t.cancelledAt,
    createdBy: people.get(t.createdByUserId) || null,
    sentBy: people.get(t.sentByUserId) || null,
    receivedBy: people.get(t.receivedByUserId) || null,
  };
}

const withEnds = [
  { model: db.StockLocation, as: 'fromLocation' },
  { model: db.StockLocation, as: 'toLocation' },
  { model: db.StockTransferItem, as: 'items' },
];

async function list(workspaceId, { status, limit = 50, before } = {}) {
  const transfers = await db.StockTransfer.findAll({
    where: { workspaceId, ...(status ? { status } : {}), ...(before ? { createdAt: { [Op.lt]: before } } : {}) },
    include: withEnds,
    order: [
      ['createdAt', 'DESC'],
      ['number', 'DESC'],
    ],
    limit: limit + 1,
  });
  const page = transfers.slice(0, limit);
  const people = await namesOf(page.flatMap((t) => [t.createdByUserId, t.sentByUserId, t.receivedByUserId]));
  return {
    transfers: page.map((t) => summary(t, people)),
    nextBefore: transfers.length > limit ? page[page.length - 1].createdAt : null,
  };
}

async function get(workspaceId, transferId, transaction = null) {
  const t = await db.StockTransfer.findOne({
    where: { id: transferId, workspaceId },
    include: withEnds,
    order: [[{ model: db.StockTransferItem, as: 'items' }, 'createdAt', 'ASC'], [{ model: db.StockTransferItem, as: 'items' }, 'id', 'ASC']],
    transaction,
  });
  if (!t) throw new NotFoundError('Stock transfer');
  const people = await namesOf([t.createdByUserId, t.sentByUserId, t.receivedByUserId]);

  // What the source could let go of now, for a draft (read only, nothing locked).
  let free = null;
  if (t.status === 'draft') {
    const variants = await db.ProductVariant.findAll({ where: { workspaceId, id: t.items.map((i) => i.variantId).filter(Boolean) }, transaction });
    free = new Map();
    for (const v of variants) {
      if (t.fromLocation.isDefault) free.set(v.id, (await defaultOf(v, transaction)).free);
      else free.set(v.id, 0);
    }
    if (!t.fromLocation.isDefault && variants.length) {
      const rows = await db.LocationStock.findAll({ where: { locationId: t.fromLocationId, variantId: variants.map((v) => v.id) }, transaction });
      for (const r of rows) free.set(r.variantId, r.quantity);
    }
  }
  return {
    transfer: {
      ...summary(t, people),
      items: t.items.map((i) => ({
        id: i.id,
        variantId: i.variantId,
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        optionValues: i.optionValues || {},
        quantity: i.quantitySent,
        quantityReceived: i.quantityReceived,
        lost: lostOf(i),
        freeAtSource: free && i.variantId ? (free.get(i.variantId) ?? 0) : null,
      })),
    },
  };
}

// ------------------------------------------------------------------ changing

async function create(workspaceId, { fromLocationId, toLocationId, note, items }, req) {
  await ensureDefault(workspaceId);
  const id = await db.sequelize.transaction(async (transaction) => {
    const { from, to } = await endsOf(workspaceId, fromLocationId, toLocationId, transaction);
    const lines = await linesOf(workspaceId, items, transaction);
    // One number after another per store, even when two are made at once.
    await db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `stock-transfers:${workspaceId}` }, transaction });
    const last = await db.StockTransfer.max('number', { where: { workspaceId }, transaction });
    const transfer = await db.StockTransfer.create(
      { workspaceId, number: (last || 0) + 1, fromLocationId: from.id, toLocationId: to.id, note: note || null, createdByUserId: req.user.id },
      { transaction }
    );
    await db.StockTransferItem.bulkCreate(lines.map((l) => ({ ...l, transferId: transfer.id })), { transaction });
    await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_transfer.create', entityType: 'StockTransfer', entityId: transfer.id, after: { number: transfer.number, fromLocationId, toLocationId, items }, req, transaction });
    return transfer.id;
  });
  return get(workspaceId, id);
}

async function update(workspaceId, transferId, changes, req) {
  await db.sequelize.transaction(async (transaction) => {
    const transfer = await lockTransfer(workspaceId, transferId, transaction);
    if (transfer.status !== 'draft') throw notDraft();
    const before = transfer.toJSON();
    const fromLocationId = changes.fromLocationId || transfer.fromLocationId;
    const toLocationId = changes.toLocationId || transfer.toLocationId;
    await endsOf(workspaceId, fromLocationId, toLocationId, transaction);
    const patch = { fromLocationId, toLocationId };
    if (changes.note !== undefined) patch.note = changes.note || null;
    await transfer.update(patch, { transaction });
    if (changes.items) {
      const lines = await linesOf(workspaceId, changes.items, transaction);
      await db.StockTransferItem.destroy({ where: { transferId: transfer.id }, transaction });
      await db.StockTransferItem.bulkCreate(lines.map((l) => ({ ...l, transferId: transfer.id })), { transaction });
    }
    await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_transfer.update', entityType: 'StockTransfer', entityId: transfer.id, before, after: { ...transfer.toJSON(), items: changes.items }, req, transaction });
  });
  return get(workspaceId, transferId);
}

/** Takes the units out of the source; they are in transit until received. */
async function send(workspaceId, transferId, req) {
  await db.sequelize.transaction(async (transaction) => {
    const transfer = await lockTransfer(workspaceId, transferId, transaction);
    if (transfer.status !== 'draft') throw notDraft();
    const { from } = await endsOf(workspaceId, transfer.fromLocationId, transfer.toLocationId, transaction);
    const items = await db.StockTransferItem.findAll({ where: { transferId: transfer.id }, transaction });
    if (items.length === 0) throw new AppError('TRANSFER_EMPTY', 'Add products to the transfer before sending it', 409);
    if (items.some((i) => !i.variantId)) throw new AppError('TRANSFER_VARIANT_GONE', 'A product of this transfer was deleted; remove its line first', 409);

    const variants = await lockVariants(workspaceId, items.map((i) => i.variantId), transaction);
    const free = await freeAt(from, variants, transaction);
    const short = items
      .filter((i) => i.quantitySent > free.get(i.variantId))
      .map((i) => ({ variantId: i.variantId, requested: i.quantitySent, free: free.get(i.variantId) }));
    if (short.length) throw new AppError('INSUFFICIENT_STOCK_AT_LOCATION', 'The location sending them does not have these units free', 409, short);

    const byId = new Map(variants.map((v) => [v.id, v]));
    for (const item of items) {
      if (!from.isDefault) await addAt(workspaceId, from.id, item.variantId, -item.quantitySent, transaction);
      // The default gives them up by itself: in transit, they are no longer its rest.
      await item.update(snapshot(await byId.get(item.variantId).reload({ include: [{ model: db.Product, as: 'product', attributes: ['id', 'name'] }], transaction })), { transaction });
    }
    await transfer.update({ status: 'in_transit', sentAt: new Date(), sentByUserId: req.user.id }, { transaction });
    await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_transfer.send', entityType: 'StockTransfer', entityId: transfer.id, after: { status: 'in_transit', items: items.map((i) => ({ variantId: i.variantId, quantity: i.quantitySent })) }, req, transaction });
  });
  return get(workspaceId, transferId);
}

/**
 * Puts what arrived into the destination. `received` names lines by id; a line
 * left out arrived in full. What did not arrive is lost and leaves the total.
 */
async function receive(workspaceId, transferId, received = [], req) {
  await db.sequelize.transaction(async (transaction) => {
    const transfer = await lockTransfer(workspaceId, transferId, transaction);
    if (transfer.status !== 'in_transit') throw new AppError('TRANSFER_NOT_IN_TRANSIT', 'Only a transfer on its way can be received', 409);
    const to = await findLocation(workspaceId, transfer.toLocationId, transaction, transaction.LOCK.SHARE);
    const items = await db.StockTransferItem.findAll({ where: { transferId: transfer.id }, transaction });

    const given = new Map(received.map((r) => [r.itemId, r.quantityReceived]));
    const errors = [];
    for (const [itemId, quantity] of given) {
      const item = items.find((i) => i.id === itemId);
      if (!item) errors.push({ field: 'items.itemId', message: 'Not a line of this transfer', itemId });
      else if (quantity > item.quantitySent) errors.push({ field: 'items.quantityReceived', message: 'More than was sent', itemId });
    }
    if (errors.length) throw new ValidationError(errors);

    await lockVariants(workspaceId, items.map((i) => i.variantId).filter(Boolean), transaction);
    for (const item of items) await item.update({ quantityReceived: given.has(item.id) ? given.get(item.id) : item.quantitySent }, { transaction });
    // Out of transit first, so the lost units below come off units the default holds again.
    await transfer.update({ status: 'received', receivedAt: new Date(), receivedByUserId: req.user.id }, { transaction });

    for (const item of items) {
      if (!item.variantId) continue; // its product was deleted: nothing to put anywhere
      if (!to.isDefault && item.quantityReceived > 0) await addAt(workspaceId, to.id, item.variantId, item.quantityReceived, transaction);
      const lost = item.quantitySent - item.quantityReceived;
      if (lost > 0) {
        await inventoryService.adjustStock(
          {
            workspaceId,
            variantId: item.variantId,
            delta: -lost,
            reason: `Lost in transfer #${transfer.number}`,
            referenceType: TRANSFER_REFERENCE,
            referenceId: transfer.id,
            actorUserId: req.user.id,
          },
          transaction
        );
      }
    }
    await recordAudit({
      workspaceId,
      actorUserId: req.user.id,
      action: 'stock_transfer.receive',
      entityType: 'StockTransfer',
      entityId: transfer.id,
      after: { status: 'received', items: items.map((i) => ({ variantId: i.variantId, sent: i.quantitySent, received: i.quantityReceived })) },
      req,
      transaction,
    });
  });
  return get(workspaceId, transferId);
}

async function cancel(workspaceId, transferId, req) {
  await db.sequelize.transaction(async (transaction) => {
    const transfer = await lockTransfer(workspaceId, transferId, transaction);
    if (transfer.status !== 'draft') throw notDraft();
    await transfer.update({ status: 'cancelled', cancelledAt: new Date(), cancelledByUserId: req.user.id }, { transaction });
    await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_transfer.cancel', entityType: 'StockTransfer', entityId: transfer.id, after: { status: 'cancelled' }, req, transaction });
  });
  return get(workspaceId, transferId);
}

module.exports = { list, get, create, update, send, receive, cancel, TRANSFER_REFERENCE };
