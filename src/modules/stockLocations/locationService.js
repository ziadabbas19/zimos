'use strict';

const { Op, QueryTypes } = require('sequelize');
const db = require('../../db/models');
const { AppError, NotFoundError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const inventoryService = require('../inventory/inventoryService');
const { placedElsewhere, inTransit, defaultOf } = require('./locationStock');

/*
 * The store's stock locations: the list, a new one, a new name, archiving an
 * empty one, what one holds, and setting what one holds (the difference moves
 * from or to the default). The rule they keep is locationStock.js's.
 *
 * A later caller (a till that sells from a location) should go through
 * setQuantity or a transfer, never write location_stock itself.
 */

/** "Main" in the store's language, the name the default location is made with. */
const defaultName = (locale) => (String(locale || '').toLowerCase().startsWith('ar') ? 'الرئيسي' : 'Main');

/**
 * The store's default location, made on first use. Two first uses at once
 * both insert; the partial unique index keeps one, the other reads it.
 */
async function ensureDefault(workspaceId, transaction) {
  const found = await db.StockLocation.findOne({ where: { workspaceId, isDefault: true }, transaction });
  if (found) return found;
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'defaultLocale'], transaction });
  if (!workspace) throw new NotFoundError('Workspace');
  await db.sequelize.query(
    `INSERT INTO stock_locations (id, workspace_id, name, is_default, created_at, updated_at)
     VALUES (gen_random_uuid(), :workspaceId, :name, true, now(), now())
     ON CONFLICT (workspace_id) WHERE is_default DO NOTHING`,
    { replacements: { workspaceId, name: defaultName(workspace.defaultLocale) }, transaction }
  );
  return db.StockLocation.findOne({ where: { workspaceId, isDefault: true }, transaction });
}

const view = (location, units) => ({
  id: location.id,
  name: location.name,
  address: location.address,
  isDefault: location.isDefault,
  archivedAt: location.archivedAt,
  units,
  createdAt: location.createdAt,
});

/** Units at each location of the store; the default's is the rest of the total. */
async function unitsByLocation(workspaceId, transaction) {
  const [row] = await db.sequelize.query(
    `SELECT (SELECT coalesce(sum(stock_on_hand), 0) FROM product_variants WHERE workspace_id = :workspaceId)::bigint AS total,
            (SELECT coalesce(sum(i.quantity_sent), 0) FROM stock_transfer_items i
               JOIN stock_transfers t ON t.id = i.transfer_id
              WHERE t.workspace_id = :workspaceId AND t.status = 'in_transit' AND i.variant_id IS NOT NULL)::bigint AS moving`,
    { replacements: { workspaceId }, type: QueryTypes.SELECT, transaction }
  );
  const placed = await db.sequelize.query(
    'SELECT location_id, sum(quantity)::bigint AS units FROM location_stock WHERE workspace_id = :workspaceId GROUP BY 1',
    { replacements: { workspaceId }, type: QueryTypes.SELECT, transaction }
  );
  const at = new Map(placed.map((r) => [r.location_id, Number(r.units)]));
  const elsewhere = [...at.values()].reduce((sum, n) => sum + n, 0);
  return { at, inTransit: Number(row.moving), rest: Number(row.total) - elsewhere - Number(row.moving) };
}

async function list(workspaceId, { archived = false } = {}) {
  await ensureDefault(workspaceId);
  const locations = await db.StockLocation.findAll({
    where: { workspaceId, ...(archived ? {} : { archivedAt: null }) },
    order: [
      ['isDefault', 'DESC'],
      ['archivedAt', 'DESC NULLS FIRST'],
      ['name', 'ASC'],
    ],
  });
  const units = await unitsByLocation(workspaceId);
  return {
    locations: locations.map((l) => view(l, l.isDefault ? units.rest : units.at.get(l.id) || 0)),
    inTransit: units.inTransit,
  };
}

async function findLocation(workspaceId, locationId, transaction, lock) {
  const location = await db.StockLocation.findOne({ where: { id: locationId, workspaceId }, transaction, ...(lock ? { lock } : {}) });
  if (!location) throw new NotFoundError('Stock location');
  return location;
}

const nameTaken = (err) =>
  err.name === 'SequelizeUniqueConstraintError'
    ? new AppError('LOCATION_NAME_TAKEN', 'Another location has this name', 409, [{ field: 'name', message: 'Pick another name' }])
    : err;

async function create(workspaceId, { name, address }, req) {
  await ensureDefault(workspaceId);
  return db.sequelize
    .transaction(async (transaction) => {
      const location = await db.StockLocation.create({ workspaceId, name, address: address || null }, { transaction });
      await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_location.create', entityType: 'StockLocation', entityId: location.id, after: location.toJSON(), req, transaction });
      return { location: view(location, 0) };
    })
    .catch((err) => {
      throw nameTaken(err);
    });
}

async function update(workspaceId, locationId, changes, req) {
  return db.sequelize
    .transaction(async (transaction) => {
      const location = await findLocation(workspaceId, locationId, transaction, transaction.LOCK.UPDATE);
      if (location.archivedAt) throw new AppError('LOCATION_ARCHIVED', 'This location is archived', 409);
      const before = location.toJSON();
      const patch = {};
      if (changes.name !== undefined) patch.name = changes.name;
      if (changes.address !== undefined) patch.address = changes.address || null;
      await location.update(patch, { transaction });
      await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_location.update', entityType: 'StockLocation', entityId: location.id, before, after: location.toJSON(), req, transaction });
      const units = await unitsByLocation(workspaceId, transaction);
      return { location: view(location, location.isDefault ? units.rest : units.at.get(location.id) || 0) };
    })
    .catch((err) => {
      throw nameTaken(err);
    });
}

/**
 * Archives a location that holds nothing and has no transfer open to or
 * from it. The row lock keeps a quantity from being set there meanwhile
 * (setQuantity reads the location FOR SHARE before it writes).
 */
async function archive(workspaceId, locationId, req) {
  return db.sequelize.transaction(async (transaction) => {
    const location = await findLocation(workspaceId, locationId, transaction, transaction.LOCK.UPDATE);
    if (location.isDefault) throw new AppError('LOCATION_IS_DEFAULT', 'The main location holds the rest of the stock and cannot be archived', 409);
    if (location.archivedAt) return { location: view(location, 0) };
    const units = Number((await db.LocationStock.sum('quantity', { where: { locationId: location.id }, transaction })) || 0);
    const openTransfers = await db.StockTransfer.count({
      where: {
        workspaceId,
        status: ['draft', 'in_transit'],
        [Op.or]: [{ fromLocationId: location.id }, { toLocationId: location.id }],
      },
      transaction,
    });
    if (units > 0 || openTransfers > 0) {
      throw new AppError('LOCATION_NOT_EMPTY', 'Move the units out and finish or cancel its transfers before archiving it', 409, { units, openTransfers });
    }
    const before = location.toJSON();
    await db.LocationStock.destroy({ where: { locationId: location.id }, transaction });
    await location.update({ archivedAt: new Date() }, { transaction });
    await recordAudit({ workspaceId, actorUserId: req.user.id, action: 'stock_location.archive', entityType: 'StockLocation', entityId: location.id, before, after: location.toJSON(), req, transaction });
    return { location: view(location, 0) };
  });
}

const variantInclude = [{ model: db.Product, as: 'product', attributes: ['id', 'name'] }];

const line = (v, quantity, free) => ({
  variantId: v.id,
  productId: v.productId,
  productName: v.product ? v.product.name : null,
  sku: v.sku,
  optionValues: v.optionValues || {},
  imageUrl: v.imageUrl,
  quantity,
  free,
});

/** What a location holds, variant by variant (the default: every variant with units left there). */
async function stockAt(workspaceId, locationId, { q, limit = 100, offset = 0 } = {}) {
  const location = await findLocation(workspaceId, locationId);
  const search = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const matches = search ? 'AND (p.name ILIKE :search OR v.sku ILIKE :search)' : '';
  const replacements = { workspaceId, locationId: location.id, search, limit, offset };

  // The default's units per variant, worked out in SQL so the page can be cut.
  const sql = location.isDefault
    ? `WITH placed AS (
         SELECT variant_id, sum(units) AS units FROM (
           SELECT variant_id, quantity AS units FROM location_stock WHERE workspace_id = :workspaceId
           UNION ALL
           SELECT i.variant_id, i.quantity_sent FROM stock_transfer_items i
             JOIN stock_transfers t ON t.id = i.transfer_id AND t.status = 'in_transit'
            WHERE t.workspace_id = :workspaceId AND i.variant_id IS NOT NULL) held GROUP BY 1)
       SELECT v.id, (v.stock_on_hand - coalesce(placed.units, 0))::int AS quantity, count(*) OVER () AS total
         FROM product_variants v JOIN products p ON p.id = v.product_id
         LEFT JOIN placed ON placed.variant_id = v.id
        WHERE v.workspace_id = :workspaceId AND v.stock_on_hand - coalesce(placed.units, 0) <> 0 ${matches}
        ORDER BY p.name, v.id LIMIT :limit OFFSET :offset`
    : `SELECT v.id, s.quantity, count(*) OVER () AS total
         FROM location_stock s JOIN product_variants v ON v.id = s.variant_id JOIN products p ON p.id = v.product_id
        WHERE s.location_id = :locationId AND s.quantity > 0 ${matches}
        ORDER BY p.name, v.id LIMIT :limit OFFSET :offset`;
  const rows = await db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
  const variants = rows.length
    ? await db.ProductVariant.findAll({ where: { workspaceId, id: rows.map((r) => r.id) }, include: variantInclude })
    : [];
  const byId = new Map(variants.map((v) => [v.id, v]));
  const items = rows
    .filter((r) => byId.has(r.id))
    .map((r) => {
      const v = byId.get(r.id);
      const quantity = Number(r.quantity);
      return line(v, quantity, location.isDefault ? Math.max(0, quantity - v.reservedStock) : quantity);
    });
  return { location: view(location, null), items, total: rows.length ? Number(rows[0].total) : 0 };
}

/**
 * Sets the units of a variant at a location other than the default. More
 * than before comes out of the default's free units; fewer goes back to it.
 * The variant's total does not change.
 */
async function setQuantity(workspaceId, locationId, variantId, quantity, req) {
  return db.sequelize.transaction(async (transaction) => {
    const location = await findLocation(workspaceId, locationId, transaction, transaction.LOCK.SHARE);
    if (location.isDefault) {
      throw new AppError('LOCATION_IS_DEFAULT', 'The main location holds what is not placed elsewhere: change the stock itself instead', 409);
    }
    if (location.archivedAt) throw new AppError('LOCATION_ARCHIVED', 'This location is archived', 409);

    const variant = await inventoryService.lockVariant(variantId, workspaceId, transaction);
    const row = await db.LocationStock.findOne({ where: { locationId: location.id, variantId: variant.id }, transaction, lock: transaction.LOCK.UPDATE });
    const current = row ? row.quantity : 0;
    const delta = quantity - current;
    if (delta > 0) {
      const { free } = await defaultOf(variant, transaction);
      if (free < delta) {
        throw new AppError('DEFAULT_LOCATION_SHORT', 'The main location does not have that many free units', 409, { variantId: variant.id, needed: delta, free });
      }
    }
    if (delta !== 0) {
      if (quantity === 0) await row.destroy({ transaction });
      else if (row) await row.update({ quantity }, { transaction });
      else await db.LocationStock.create({ workspaceId, locationId: location.id, variantId: variant.id, quantity }, { transaction });
      await recordAudit({
        workspaceId,
        actorUserId: req.user.id,
        action: 'stock_location.set_quantity',
        entityType: 'StockLocation',
        entityId: location.id,
        before: { variantId: variant.id, quantity: current },
        after: { variantId: variant.id, quantity },
        req,
        transaction,
      });
    }
    const { units } = await defaultOf(variant, transaction);
    return { variantId: variant.id, locationId: location.id, quantity, defaultQuantity: units };
  });
}

/** A product's variants, location by location (the default's remainder included). */
async function productStock(workspaceId, productId) {
  const product = await db.Product.findOne({ where: { id: productId, workspaceId }, attributes: ['id'] });
  if (!product) throw new NotFoundError('Product');
  const fallback = await ensureDefault(workspaceId);
  const [locations, variants] = await Promise.all([
    db.StockLocation.findAll({ where: { workspaceId, archivedAt: null }, order: [['isDefault', 'DESC'], ['name', 'ASC']] }),
    db.ProductVariant.findAll({ where: { workspaceId, productId: product.id }, order: [['createdAt', 'ASC'], ['id', 'ASC']] }),
  ]);
  const ids = variants.map((v) => v.id);
  const [placed, moving, rows] = await Promise.all([
    placedElsewhere(ids, null),
    inTransit(ids, null),
    ids.length ? db.LocationStock.findAll({ where: { variantId: ids }, attributes: ['locationId', 'variantId', 'quantity'] }) : [],
  ]);
  return {
    locations: locations.map((l) => ({ id: l.id, name: l.name, isDefault: l.isDefault })),
    variants: variants.map((v) => {
      // Every open location answers, with 0 where it holds none of this variant.
      const quantities = Object.fromEntries(locations.map((l) => [l.id, 0]));
      quantities[fallback.id] = v.stockOnHand - placed.get(v.id);
      for (const r of rows) if (r.variantId === v.id && r.locationId in quantities) quantities[r.locationId] = r.quantity;
      return {
        variantId: v.id,
        sku: v.sku,
        optionValues: v.optionValues || {},
        stockOnHand: v.stockOnHand,
        reservedStock: v.reservedStock,
        inTransit: moving.get(v.id),
        quantities,
      };
    }),
  };
}

module.exports = { ensureDefault, defaultName, list, create, update, archive, stockAt, setQuantity, productStock, findLocation, line };
