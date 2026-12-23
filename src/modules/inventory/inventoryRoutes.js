'use strict';

const { Router } = require('express');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission } = require('../../core/middleware/rbac');
const { PERMISSIONS } = require('../../core/security/permissions');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');
const controller = require('./inventoryController');
const schemas = require('./inventoryValidation');

const router = Router({ mergeParams: true });
router.use(authenticate, resolveTenant);

// A product's stock history (stockHistory.js, STORE_FEATURES stock_history). Two segments, so never taken for a variant id.
const stockHistory = require('./stockHistory');
router.get(
  '/products/:productId/history',
  requireStoreFeature('stock_history'),
  validate(stockHistory.schema), requirePermission(PERMISSIONS.INVENTORY_VIEW),
  stockHistory.handler
);
router.get('/:variantId', requirePermission(PERMISSIONS.INVENTORY_VIEW), controller.getStock);
router.post('/:variantId/adjust', validate(schemas.adjust), requirePermission(PERMISSIONS.INVENTORY_MANAGE), controller.adjust);
router.post('/:variantId/restock', validate(schemas.restock), requirePermission(PERMISSIONS.INVENTORY_MANAGE), controller.restock);

module.exports = router;
