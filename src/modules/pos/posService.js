'use strict';

const { Op, QueryTypes } = require('sequelize');
const db = require('../../db/models');
const { AppError, AuthorizationError, NotFoundError } = require('../../core/errors/AppError');
const { PERMISSIONS } = require('../../core/security/permissions');
const orderService = require('../orders/orderService');
const { afterOrderCompleted } = require('../orders/orderCompletion');
const { setFinancialState, setFulfillmentState } = require('../orders/orderStateService');
const inventoryService = require('../inventory/inventoryService');
const { effectiveVariantPrice } = require('../catalog/productPage');
const { ensureDefault, findLocation } = require('../stockLocations/locationService');
const { freeOfDefault } = require('../stockLocations/locationStock');
const { WALK_IN_PHONE } = require('../customers/walkIn');

/*
 * The till: a sale rung up in the dashboard, at one of the store's stock
 * locations, paid in cash or on the shop's own card machine, handed over on
 * the spot.
 *
 * A sale is an order built by orderService.createOrder, the path "Create
 * order" uses (prices, automatic discounts and codes, tax, invoice, the
 * customer by phone), with source 'pos' and no shipping. In the same
 * transaction it is paid (amount_paid = the total, financial state paid)
 * and fulfilled (stage delivered), and its units leave the location:
 *
 *   location FOR SHARE → variants FOR UPDATE in id order (the order's
 *   reservations, lines sorted by variant) → the location's stock rows
 *
 * the stock locations' lock order (stockLocations/locationStock.js). The
 * reservation the order made is then committed at the location
 * (inventoryService.commitAtLocation): off the location's units and off the
 * variant's total together, so the default location never pays for a sale
 * made elsewhere. A till sells what the location holds: no overselling or
 * pre-orders there (409 INSUFFICIENT_STOCK_AT_LOCATION).
 *
 * Like an order paid online, a till sale never enters the confirmation
 * queue: its confirmation state stays pending, which the stage and the
 * reports read as "paid, nothing to confirm" (orders/orderStage.js).
 *
 * Card is recorded only: the money went through the shop's own machine, so
 * no payment row and no gateway. A refund of a till sale is the order's
 * usual refund (payments/paymentService.processRefund): with no gateway
 * payment it is recorded and the merchant hands the money back.
 */

const SOURCE = 'pos';
// Stamped like createOrder's own reservations so the order's hold reads zero once
// committed (inventory/orderStock.js): a later cancel or release gives back nothing twice.
const REFERENCE = 'order_pending';

const num = (v) => (v === null || v === undefined ? null : Number(v));
const isArabic = (locale) => String(locale || '').toLowerCase().startsWith('ar');

/** The store's open locations, the default first (made on first use). */
async function locations(workspaceId) {
  await ensureDefault(workspaceId);
  const rows = await db.StockLocation.findAll({
    where: { workspaceId, archivedAt: null },
    order: [
      ['isDefault', 'DESC'],
      ['name', 'ASC'],
    ],
  });
  return { locations: rows.map((l) => ({ id: l.id, name: l.name, address: l.address, isDefault: l.isDefault })) };
}

async function openLocation(workspaceId, locationId, transaction, lock) {
  const location = await findLocation(workspaceId, locationId, transaction, lock);
  if (location.archivedAt) throw new AppError('LOCATION_ARCHIVED', 'This location is archived', 409);
  return location;
}

/** What the till may sell of each variant at `location` now. */
async function availableAt(location, variants) {
  if (location.isDefault) return freeOfDefault(variants, null);
  const out = new Map();
  const rows = variants.length ? await db.LocationStock.findAll({ where: { locationId: location.id, variantId: variants.map((v) => v.id) } }) : [];
  const there = new Map(rows.map((r) => [r.variantId, r.quantity]));
  // Orders hold units of the store as a whole: with the rest spoken for, a branch cannot sell all it has.
  for (const v of variants) out.set(v.id, Math.min(there.get(v.id) || 0, v.allowOverselling ? Infinity : v.stockOnHand - v.reservedStock));
  return out;
}

const firstImage = (product) => {
  const media = Array.isArray(product.media) ? product.media : [];
  const image = media.find((m) => m && m.url && (!m.type || m.type === 'image'));
  return image ? image.url : null;
};

/** Active products matching `q` (name, SKU or barcode), their variants priced and counted at the location. */
async function products(workspaceId, { locationId, q, limit = 30 }) {
  const location = await openLocation(workspaceId, locationId);
  const text = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const ids = await db.sequelize.query(
    `SELECT p.id FROM products p
      WHERE p.workspace_id = :workspaceId AND p.status = 'active'
        ${text ? `AND (p.name ILIKE :text OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.status = 'active' AND (v.sku ILIKE :text OR v.barcode ILIKE :text)))` : ''}
      ORDER BY p.name, p.id LIMIT :limit`,
    { replacements: { workspaceId, text, limit }, type: QueryTypes.SELECT }
  );
  if (ids.length === 0) return { location: { id: location.id, name: location.name, isDefault: location.isDefault }, products: [] };
  const found = await db.Product.findAll({
    where: { workspaceId, id: ids.map((r) => r.id) },
    include: [{ model: db.ProductVariant, as: 'variants', where: { status: 'active' }, required: true }],
    order: [
      ['name', 'ASC'],
      ['id', 'ASC'],
      [{ model: db.ProductVariant, as: 'variants' }, 'createdAt', 'ASC'],
      [{ model: db.ProductVariant, as: 'variants' }, 'id', 'ASC'],
    ],
  });
  const available = await availableAt(location, found.flatMap((p) => p.variants));
  return {
    location: { id: location.id, name: location.name, isDefault: location.isDefault },
    products: found.map((p) => ({
      productId: p.id,
      name: p.name,
      imageUrl: firstImage(p),
      variants: p.variants.map((v) => {
        const price = effectiveVariantPrice(v, p);
        return {
          variantId: v.id,
          sku: v.sku,
          barcode: v.barcode,
          optionValues: v.optionValues || {},
          priceAmount: Number(price.priceAmount),
          compareAtAmount: num(price.compareAtAmount),
          currency: v.currency,
          imageUrl: v.imageUrl || firstImage(p),
          available: Math.max(0, available.get(v.id) || 0),
        };
      }),
    })),
  };
}

/**
 * The store's one walk-in customer, for a sale rung up without a phone: an
 * order needs a customer, and a made-up phone would be messaged. Its
 * phone_normalized is no phone at all, so no number typed anywhere finds it.
 */
async function walkIn(workspaceId, transaction) {
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'defaultLocale'], transaction });
  const fullName = isArabic(workspace && workspace.defaultLocale) ? 'عميل المحل' : 'Walk-in customer';
  const [customer] = await db.Customer.findOrCreate({
    where: { workspaceId, phoneNormalized: WALK_IN_PHONE },
    defaults: { workspaceId, phoneNormalized: WALK_IN_PHONE, phoneRaw: null, fullName, source: SOURCE },
    transaction,
  });
  return customer;
}

/** Typed prices and a typed discount lower what the store asks: discounts.manage only. */
function assertMayPrice(body, req) {
  const typed = body.items.some((i) => i.unitPriceAmount !== undefined && i.unitPriceAmount !== null) || Number(body.discountAmount) > 0;
  if (typed && !req.tenant.hasPermission(PERMISSIONS.DISCOUNTS_MANAGE)) {
    throw new AuthorizationError(`Missing required permission: ${PERMISSIONS.DISCOUNTS_MANAGE}`);
  }
}

class PreviewDone extends Error {
  constructor(result) {
    super('preview');
    this.result = result;
  }
}

const itemView = (i) => ({
  variantId: i.variantId,
  name: i.productNameSnapshot,
  options: i.variantOptionsSnapshot || {},
  sku: i.skuSnapshot,
  quantity: i.quantity,
  unitPriceAmount: Number(i.unitPriceAmount),
  lineTotalAmount: Number(i.lineTotalAmount),
});

const totals = (order) => ({
  currency: order.currency,
  subtotalAmount: Number(order.subtotalAmount),
  discountAmount: Number(order.discountAmount),
  taxAmount: Number(order.taxAmount),
  totalAmount: Number(order.totalAmount),
});

/**
 * Rings the sale up in one transaction; `preview` rolls it all back once
 * priced and counted, so the till shows the total createOrder will charge
 * (and a shortage at the location) before any money changes hands.
 */
async function ringUp(workspaceId, body, req, { preview = false } = {}) {
  assertMayPrice(body, req);
  await ensureDefault(workspaceId);
  const actorUserId = req.user.id;
  // Variants in id order: createOrder reserves line by line, and the variants are the lock after the location.
  const items = [...body.items].sort((a, b) => (a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0));
  const unitPrices = new Map(items.filter((i) => i.unitPriceAmount !== undefined && i.unitPriceAmount !== null).map((i) => [i.variantId, i.unitPriceAmount]));
  const phone = body.customer && body.customer.phone ? String(body.customer.phone).trim() : '';

  const run = async (transaction) => {
    const location = await openLocation(workspaceId, body.locationId, transaction, transaction.LOCK.SHARE);
    const known = phone ? null : await walkIn(workspaceId, transaction);
    const contact = phone ? { fullName: (body.customer.fullName || '').trim() || null, phone } : { fullName: known.fullName, phone: null };

    const { order, items: lines } = await orderService.createOrder(
      workspaceId,
      {
        items: items.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
        contact,
        paymentMethod: body.paymentMethod || 'cash',
        discountCode: body.discountCode || undefined,
        notes: body.note || undefined,
      },
      req,
      {
        transaction,
        source: SOURCE,
        // Handed over at the counter: nothing to ship.
        shippingOverride: { amount: 0 },
        customer: known,
        staffPricing: { unitPrices, discountAmount: body.discountAmount || 0 },
      }
    );

    for (const line of [...lines].sort((a, b) => (a.variantId < b.variantId ? -1 : 1))) {
      await inventoryService.commitAtLocation(
        { workspaceId, location, variantId: line.variantId, quantity: line.quantity, referenceType: REFERENCE, referenceId: order.id, actorUserId },
        transaction
      );
    }

    const total = Number(order.totalAmount);
    if (preview) throw new PreviewDone({ ...totals(order), items: lines.map(itemView) });

    const cash = body.paymentMethod === 'cash';
    if (cash && Number(body.cashReceivedAmount) < total) {
      throw new AppError('CASH_SHORT', 'The cash received is less than the total', 422, { totalAmount: total, cashReceivedAmount: Number(body.cashReceivedAmount) });
    }
    await order.update(
      { amountPaid: total, posLocationId: location.id, posUserId: actorUserId, posCashReceivedAmount: cash ? Number(body.cashReceivedAmount) : null },
      { transaction }
    );
    await setFinancialState(workspaceId, order.id, 'paid', req, transaction);
    await setFulfillmentState(workspaceId, order.id, 'fulfilled', req, transaction);
    return order;
  };

  try {
    const order = await db.sequelize.transaction(run);
    await afterOrderCompleted(workspaceId, order);
    return getSale(workspaceId, order.id);
  } catch (err) {
    if (err instanceof PreviewDone) return err.result;
    throw err;
  }
}

/** A till sale as its receipt reads it. */
async function getSale(workspaceId, orderId) {
  const order = await db.Order.findOne({
    where: { id: orderId, workspaceId, source: SOURCE, posLocationId: { [Op.ne]: null } },
    include: [{ model: db.OrderItem, as: 'items' }],
    order: [[{ model: db.OrderItem, as: 'items' }, 'createdAt', 'ASC']],
  });
  if (!order) throw new NotFoundError('Sale');
  const [location, cashier] = await Promise.all([
    db.StockLocation.findOne({ where: { id: order.posLocationId }, attributes: ['id', 'name'] }),
    order.posUserId ? db.User.findByPk(order.posUserId, { attributes: ['id', 'fullName'] }) : null,
  ]);
  const received = num(order.posCashReceivedAmount);
  const contact = order.contactSnapshot || {};
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    ...totals(order),
    paymentMethod: order.paymentMethod,
    cashReceivedAmount: received,
    changeAmount: received === null ? null : received - Number(order.totalAmount),
    location: location ? { id: location.id, name: location.name } : null,
    cashier: cashier ? { id: cashier.id, name: cashier.fullName } : null,
    customer: { name: contact.fullName || null, phone: contact.phone || null },
    items: (order.items || []).map(itemView),
  };
}

module.exports = { SOURCE, WALK_IN_PHONE, locations, products, ringUp, getSale };
