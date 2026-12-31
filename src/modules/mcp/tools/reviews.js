'use strict';

const Joi = require('joi');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { requireGrowthFeature } = require('../../billing/growthFeatures');
const reviews = require('../../reviews/reviewService');
const { uuid, pass } = require('./shared');

/** Reviews for the assistant: what was said and whether shoppers see it, without who wrote it. */

const gate = requireGrowthFeature('reviews');
// What shoppers will see, and the dashboard action that does it.
const SHOW = { full: 'approve', stars: 'approve_stars', hidden: 'hide' };

const reviewOut = (r) => ({
  reviewId: r.id,
  about: r.kind,
  product: r.product ? r.product.name : null,
  productId: r.productId,
  rating: r.rating,
  comment: r.comment,
  status: r.status,
  shows: r.status !== 'approved' ? 'hidden' : r.showText ? 'full' : 'stars',
  ...(r.purchase ? { purchase: r.purchase.state } : {}),
  at: r.reviewedAt || r.createdAt,
});

async function listReviews({ workspaceId, args, req }) {
  await pass(req, gate);
  const { page, limit, ...filters } = args;
  const { reviews: rows, total, counts } = await reviews.listReviews(workspaceId, { ...filters, limit, offset: (page - 1) * limit }, req);
  return { counts, total, reviews: rows.map(reviewOut) };
}

async function showReview({ workspaceId, args, req }) {
  await pass(req, gate);
  return { review: reviewOut(await reviews.moderateReview(workspaceId, args.reviewId, { action: SHOW[args.show] }, req)) };
}

module.exports = [
  {
    name: 'list_reviews',
    title: 'List reviews',
    description: 'Reviews of the products and the store, newest first: stars, text, whether the writer bought the product, and whether it shows on the store. counts gives how many wait for approval. Names are never included.',
    scope: 'reviews:read',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    readOnly: true,
    input: Joi.object({
      status: Joi.string().valid('pending', 'approved', 'rejected').description('pending waits for the merchant'),
      kind: Joi.string().valid('product', 'store'),
      productId: uuid(),
      page: Joi.number().integer().min(1).max(1000).default(1),
      limit: Joi.number().integer().min(1).max(50).default(20),
    }),
    run: listReviews,
  },
  {
    name: 'show_review',
    title: 'Show or hide a review',
    description: 'Shows a review on the store in full, shows its stars without its text, or hides it. Shoppers see the change right away. A hidden review is not deleted. Ask the merchant before hiding a review because it is negative.',
    scope: 'reviews:write',
    permission: PERMISSIONS.PRODUCTS_MANAGE,
    input: Joi.object({ reviewId: uuid().required(), show: Joi.string().valid(...Object.keys(SHOW)).required() }),
    run: showReview,
  },
];
