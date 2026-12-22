'use strict';

const { Router } = require('express');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission } = require('../../core/middleware/rbac');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');
const { PERMISSIONS } = require('../../core/security/permissions');
const controller = require('./disputeController');
const schemas = require('./disputeValidation');

// Mounted at /api/v1/workspaces/:workspaceId/payment-disputes, while
// STORE_FEATURES names payment_disputes; otherwise 404 FEATURE_UNAVAILABLE.
//
// A dispute is money taken back from a payment, so it is read and written as
// the order's payments and refunds are (payments/paymentRoutes): orders.view
// to see it, refunds.manage to record it or change it.
const router = Router({ mergeParams: true });
router.use(requireStoreFeature('payment_disputes'));
router.use(authenticate, resolveTenant);

const READ = requirePermission(PERMISSIONS.ORDERS_VIEW);
const WRITE = requirePermission(PERMISSIONS.REFUNDS_MANAGE);

router.get('/', validate(schemas.list), READ, controller.list);
router.post('/', validate(schemas.create), WRITE, controller.create);
router.get('/:disputeId', validate(schemas.get), READ, controller.get);
router.patch('/:disputeId', validate(schemas.update), WRITE, controller.update);

module.exports = router;
