'use strict';

const db = require('../../db/models');
const { normalizePhone } = require('../../core/utils/phone');

/**
 * Marketing messages (SPEC §6.4): abandoned-checkout recovery, the review
 * request and messages to a new lead are not about an order the customer is
 * waiting on, so they are never sent to a phone that answered STOP
 * (marketing_opt_outs) or that the store blocked (blocked_entries, or a
 * blacklisted customer). Order updates — confirmation, shipping, delivery —
 * still go out: the customer asked for those by ordering.
 *
 * What a step sends counts too, not only what started the rule: a message with
 * the review link is a review request, also at the end of a "delivered" sequence.
 */
const MARKETING_TRIGGERS = new Set(['checkout.abandoned', 'lost_order.created', 'review.request', 'lead.created']);

const isMarketing = (trigger) => MARKETING_TRIGGERS.has(trigger);

const asksReview = (step) => /\{\{\s*review_link\s*\}\}/.test(JSON.stringify([step.params, step.subject, step.body]));

/** Why this order's customer is not asked for a review any more; null when they may be. */
function reviewRefusal(order) {
  if (!order) return null;
  if (order.cancelledAt) return 'the order was cancelled';
  if (order.fulfillmentState === 'returned') return 'the order was returned';
  if (['refunded', 'partially_refunded'].includes(order.financialState)) return 'the order was refunded';
  return null;
}

/**
 * Null when the message may go out; otherwise why it may not. `email`, when
 * given, is checked too: an unsubscribe from a marketing email
 * (notifications/marketingUnsubscribe.js) and an email the store blocked.
 */
async function refusal(workspaceId, phone, email = null) {
  const phoneNormalized = phone ? normalizePhone(phone) : null;
  if (phoneNormalized) {
    if (await db.MarketingOptOut.count({ where: { workspaceId, phoneNormalized } })) return 'the customer replied STOP to marketing messages';
    if (await db.BlockedEntry.count({ where: { workspaceId, type: 'phone', value: phoneNormalized } })) return 'the phone number is blocked';
    if (await db.Customer.count({ where: { workspaceId, phoneNormalized, isBlacklisted: true } })) return 'the customer is blacklisted';
  }
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (address) {
    if (await db.MarketingOptOut.count({ where: { workspaceId, email: address } })) return 'the customer unsubscribed from marketing emails';
    if (await db.BlockedEntry.count({ where: { workspaceId, type: 'email', value: address } })) return 'the email address is blocked';
  }
  return null;
}

module.exports = { MARKETING_TRIGGERS, isMarketing, asksReview, reviewRefusal, refusal };
