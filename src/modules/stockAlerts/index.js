'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const { Op } = require('sequelize');
const db = require('../../db/models');
const logger = require('../../core/utils/logger');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { resolvePublicWorkspace } = require('../../core/middleware/publicWorkspace');
const { requirePermission } = require('../../core/middleware/rbac');
const { PERMISSIONS } = require('../../core/security/permissions');
const { AppError, NotFoundError } = require('../../core/errors/AppError');
const { normalizePhone } = require('../../core/utils/phone');
const { clientIp } = require('../../core/middleware/clientIp');
const { requireStoreFeature, storeFeatureOn } = require('../../core/middleware/storeFeatures');

/*
 * Back-in-stock alerts.
 *
 * - A shopper leaves an email or phone on a sold-out variant (available ≤ 0 and no overselling).
 *   One waiting alert per variant and address; at most 20 alerts an hour
 *   from one IP.
 * - When the variant's available stock goes from ≤ 0 to > 0 (a hook on the
 *   variant row, like product.low_stock), `variant.back_in_stock` is
 *   recorded; its consumer tells every waiting shopper once (email, or SMS)
 *   with a link to the product, and marks them notified.
 * - The merchant sees the waiting demand per product and variant.
 * - Off (STORE_FEATURES without stock_alerts): no new alert is taken and the
 *   hook records nothing.
 * Only a stock change is announced: no marketing consent is assumed, and the
 * address is used for this one message.
 */

const MAX_PER_IP_HOUR = 20;
const BATCH = 200;

const availableOf = (v) => (Number(v.stockOnHand) || 0) - (Number(v.reservedStock) || 0);

// ------------------------------------------------------------------ hook --

async function afterUpdate(variant, options) {
  try {
    const prev = variant._previousDataValues || {};
    if (!('stockOnHand' in prev) && !('reservedStock' in prev)) return;
    if (!storeFeatureOn('stock_alerts')) return;
    const before = (Number(prev.stockOnHand ?? variant.stockOnHand) || 0) - (Number(prev.reservedStock ?? variant.reservedStock) || 0);
    if (!(before <= 0 && availableOf(variant) > 0)) return;
    const transaction = options && options.transaction ? options.transaction : null;
    if (!(await db.StockAlert.count({ where: { variantId: variant.id, status: 'waiting' }, transaction }))) return;
    await require('../../core/outbox/outbox').record(transaction, 'variant.back_in_stock', { workspaceId: variant.workspaceId, productId: variant.productId, variantId: variant.id });
  } catch (err) {
    logger.error(`[stockAlerts] ${variant && variant.id}: ${err.message}`);
  }
}
let installed = false;
function install() {
  if (installed) return;
  installed = true;
  db.ProductVariant.addHook('afterUpdate', 'zimosBackInStock', afterUpdate);
}
install();

// -------------------------------------------------------------- shopper --

async function subscribe(workspace, { variantId, email, phone, locale }, ip) {
  const variant = await db.ProductVariant.findOne({ where: { id: variantId, workspaceId: workspace.id }, include: [{ model: db.Product, as: 'product', attributes: ['id', 'status'] }] });
  if (!variant || !variant.product || variant.product.status !== 'active') throw new NotFoundError('Product');
  if (variant.allowOverselling || availableOf(variant) > 0) throw new AppError('IN_STOCK', 'This product is in stock — you can order it now', 409);
  let channel;
  let target;
  if (email) {
    channel = 'email';
    target = String(email).trim().toLowerCase();
  } else {
    channel = 'sms';
    target = normalizePhone(phone);
    if (!target) throw new AppError('INVALID_PHONE', 'A valid phone number is required', 422, [{ field: 'phone', message: 'Check the number' }]);
  }
  if (ip && (await db.StockAlert.count({ where: { requestIp: ip, createdAt: { [Op.gt]: new Date(Date.now() - 3600e3) } } })) >= MAX_PER_IP_HOUR) {
    throw new AppError('TOO_MANY_REQUESTS', 'Too many alerts asked — try again later', 429);
  }
  const existing = await db.StockAlert.findOne({ where: { variantId, target, status: 'waiting' } });
  if (!existing) {
    await db.StockAlert.create({ workspaceId: workspace.id, productId: variant.productId, variantId, channel, target, locale: locale || null, requestIp: ip || null }).catch((err) => {
      if (err.name !== 'SequelizeUniqueConstraintError') throw err;
    });
  }
  return { subscribed: true, channel };
}

// ------------------------------------------------------------- consumer --

async function notify(event) {
  const p = event.payload || {};
  const workspaceId = event.workspaceId || p.workspaceId;
  if (!workspaceId || !p.variantId) return null;
  const variant = await db.ProductVariant.findOne({ where: { id: p.variantId, workspaceId }, include: [{ model: db.Product, as: 'product', attributes: ['id', 'name', 'slug', 'status'] }] });
  // Sold out again before we got here, or gone: the shoppers keep waiting.
  if (!variant || !variant.product || variant.product.status !== 'active' || availableOf(variant) <= 0) return null;
  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['id', 'name', 'slug', 'defaultLocale', 'settings'] });
  const origin = await require('../domains/primaryHost').storeOriginOf(workspace);
  const url = `${origin}/products/${encodeURIComponent(variant.product.slug || variant.product.id)}`;
  const options = variant.optionValues && Object.keys(variant.optionValues).length ? ` (${Object.values(variant.optionValues).join(' / ')})` : '';
  const name = `${variant.product.name}${options}`;
  const send = require('../notifications/notify');
  // Only a message that went out ends the wait. Those left waiting are the oldest, so the next batch starts after them.
  let left = 0;
  let toRetry = 0;
  for (;;) {
    const batch = await db.StockAlert.findAll({ where: { variantId: variant.id, status: 'waiting' }, limit: BATCH, offset: left, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
    if (!batch.length) break;
    const before = toRetry;
    for (const a of batch) {
      // Taken before it is sent: two restocks at once tell a shopper once.
      const [taken] = await db.StockAlert.update({ status: 'notified', notifiedAt: new Date() }, { where: { id: a.id, status: 'waiting' } });
      if (taken !== 1) continue;
      const lang = (a.locale || (workspace && workspace.defaultLocale)) === 'en' ? 'en' : 'ar';
      let sent;
      if (a.channel === 'email') {
        sent = await send.email({ recipient: a.target, template: 'back_in_stock', data: { productName: name, url, storeName: workspace ? workspace.name : '', locale: lang }, workspaceId });
      } else {
        const body = lang === 'en' ? `${name} is back in stock at ${workspace.name}: ${url}` : `${name} رجع متاح في ${workspace.name}: ${url}`;
        sent = await send.sms({ recipient: a.target, template: 'back_in_stock', data: { body }, workspaceId });
      }
      if (sent.status !== 'sent') {
        await db.StockAlert.update({ status: 'waiting', notifiedAt: null }, { where: { id: a.id } });
        left += 1;
        if (sent.status === 'failed' && !sent.permanent) toRetry += 1;
      }
    }
    // Not one of a batch went: the provider is down, or the day's SMS cap is reached.
    if (toRetry - before === batch.length) break;
  }
  // The queue runs this again for the ones still waiting.
  if (toRetry > 0) throw new Error(`${toRetry} back-in-stock message(s) could not be sent`);
  return null;
}

// --------------------------------------------------------------- staff --

async function summary(workspaceId) {
  const rows = await db.sequelize.query(
    `SELECT a.product_id AS "productId", p.name AS "productName", a.variant_id AS "variantId", v.sku, v.option_values AS "optionValues",
            COUNT(*) FILTER (WHERE a.status = 'waiting')::int AS waiting,
            COUNT(*) FILTER (WHERE a.status = 'notified')::int AS notified,
            MAX(a.created_at) AS "lastRequestAt"
       FROM stock_alerts a JOIN products p ON p.id = a.product_id JOIN product_variants v ON v.id = a.variant_id
      WHERE a.workspace_id = :workspaceId
      GROUP BY a.product_id, p.name, a.variant_id, v.sku, v.option_values
      ORDER BY waiting DESC, "lastRequestAt" DESC
      LIMIT 200`,
    { replacements: { workspaceId }, type: db.Sequelize.QueryTypes.SELECT }
  );
  return { variants: rows };
}

// ----------------------------------------------------------------- routes --

// Mounted at /api/v1/store/:workspaceId/stock-alerts.
const store = Router({ mergeParams: true });
store.use(requireStoreFeature('stock_alerts'));
store.post(
  '/',
  resolvePublicWorkspace,
  validate({
    params: Joi.object({ workspaceId: Joi.string().required() }),
    body: Joi.object({ variantId: Joi.string().uuid().required(), email: Joi.string().trim().email().max(255), phone: Joi.string().trim().min(6).max(32), locale: Joi.string().valid('ar', 'en', 'fr') }).xor('email', 'phone'),
  }),
  asyncHandler(async (req, res) => res.status(201).json(await subscribe(req.publicWorkspace, req.body, clientIp(req))))
);

// Mounted at /api/v1/workspaces/:workspaceId/stock-alerts (products.view).
const staff = Router({ mergeParams: true });
staff.use(requireStoreFeature('stock_alerts'));
staff.use(authenticate, resolveTenant, requirePermission(PERMISSIONS.PRODUCTS_VIEW));
staff.get('/', validate({ params: Joi.object({ workspaceId: Joi.string().uuid().required() }) }), asyncHandler(async (req, res) => res.json(await summary(req.tenant.workspaceId))));

module.exports = { store, staff, notify, subscribe, install };
