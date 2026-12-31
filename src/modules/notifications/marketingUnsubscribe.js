'use strict';

const crypto = require('crypto');
const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const db = require('../../db/models');
const env = require('../../config/env');
const validate = require('../../core/middleware/validate');
const { AppError } = require('../../core/errors/AppError');
const { recordAudit } = require('../audit/auditService');
const { normalizePhone } = require('../../core/utils/phone');

/**
 * STOP for marketing emails (SPEC §14.5, §6.4): the abandoned-cart email ends
 * with an unsubscribe link, the email form of the STOP reply on WhatsApp.
 *
 * The link names the checkout it was sent for, signed here, so it cannot be
 * forged to unsubscribe somebody else. Opening it records the checkout's
 * email in marketing_opt_outs, and its phone too when it had one. One STOP
 * covers both channels, as a STOP reply on WhatsApp does: the person asked
 * the store to stop marketing to them. automations/marketingGuard.js then
 * skips them for every marketing message. A newsletter sign-up opts back in
 * (offers/engagement.js).
 *
 * An automation's marketing SMS or email carries the same kind of link for the
 * checkout, order or customer it is about, in a short token: an SMS is paid by
 * its length. Consent switched off by staff or in the shopper's account
 * records the same opt-out (consentChanged).
 *
 *   POST /store/:workspaceId/marketing/unsubscribe { token } → { ok, storeName }
 *
 * With EMAIL_CAMPAIGNS_ENABLED it also takes a campaign email's token
 * (`c1.…`, emailCampaigns/campaignUnsubscribe.js): the same page serves both.
 */

const signingKey = crypto.createHash('sha256').update(`marketing-unsubscribe:${env.jwt.accessSecret}`).digest();
const sign = (payload) => crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');

function tokenFor(workspaceId, checkoutSessionId) {
  const payload = `${workspaceId}.${checkoutSessionId}`;
  return `${Buffer.from(payload).toString('base64url')}.${sign(payload)}`;
}

/** The checkout id the token names for this store, or null. */
function readToken(token, workspaceId) {
  if (typeof token !== 'string') return null;
  const [encoded, signature] = token.split('.');
  if (!encoded || !signature) return null;
  const payload = Buffer.from(encoded, 'base64url').toString('utf8');
  const expected = sign(payload);
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  const [ws, sessionId] = payload.split('.');
  return ws === workspaceId && sessionId ? sessionId : null;
}

/** The link for one checkout, on the store's own address; null when the store has none. */
function linkFor(base, workspaceId, checkoutSessionId) {
  return base ? `${base}/unsubscribe?t=${encodeURIComponent(tokenFor(workspaceId, checkoutSessionId))}` : null;
}

// The short token: what it is about, its id, and half a signature (enough for a link that only ever opts out).
const KIND_OF = { checkout: 's', order: 'o', customer: 'c' };
const SHORT_TOKEN = /^([soc])([\w-]{22})\.([\w-]{22})$/;
const shortSignature = (workspaceId, kind, id) => sign(`${workspaceId}.${kind}:${id}`).slice(0, 22);

/** The link for an automation's subject (automations/automationContext.js); null when the store has no address. */
function linkForSubject(base, workspaceId, subject) {
  const row = subject.session || subject.order || subject.customer;
  const kind = KIND_OF[subject.kind];
  if (!base || !kind || !row) return null;
  return `${base}/unsubscribe?t=${kind}${Buffer.from(row.id.replace(/-/g, ''), 'hex').toString('base64url')}.${shortSignature(workspaceId, kind, row.id)}`;
}

/** { kind, id } of a token of either shape for this store, or null. */
function readAnyToken(token, workspaceId) {
  const short = typeof token === 'string' ? token.match(SHORT_TOKEN) : null;
  if (!short) {
    const sessionId = readToken(token, workspaceId);
    return sessionId ? { kind: 's', id: sessionId } : null;
  }
  const [, kind, encoded, signature] = short;
  const id = Buffer.from(encoded, 'base64url').toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(shortSignature(workspaceId, kind, id))) ? { kind, id } : null;
}

/** Whom the token's row belongs to: { email, phoneNormalized, entityType }, or null when it is gone. */
async function contactOf(workspaceId, { kind, id }) {
  const where = { id, workspaceId };
  if (kind === 'o') {
    const order = await db.Order.findOne({ where, attributes: ['id', 'contactSnapshot'] });
    const contact = (order && order.contactSnapshot) || {};
    return order && { email: contact.email, phoneNormalized: contact.phone ? normalizePhone(contact.phone) : null, entityType: 'Order' };
  }
  if (kind === 'c') {
    const customer = await db.Customer.findOne({ where, attributes: ['id', 'email', 'phoneNormalized'] });
    return customer && { email: customer.email, phoneNormalized: customer.phoneNormalized, entityType: 'Customer' };
  }
  const session = await db.CheckoutSession.findOne({ where });
  return session && { email: (session.contactFields || {}).email, phoneNormalized: session.phoneNormalized, entityType: 'CheckoutSession' };
}

const addressOf = (email) => (typeof email === 'string' && email.trim() ? email.trim().toLowerCase().slice(0, 255) : null);

/** Records the phone, the address, or both on one row of marketing_opt_outs. Safe to repeat. */
async function recordOptOut({ workspaceId, phoneNormalized, email, source, word }, transaction) {
  // The address may already be on a row of its own (an earlier unsubscribe without a phone).
  const emailTaken = email ? await db.MarketingOptOut.count({ where: { workspaceId, email }, transaction }) : 0;
  if (phoneNormalized) {
    const [row] = await db.MarketingOptOut.findOrCreate({
      where: { workspaceId, phoneNormalized },
      defaults: { workspaceId, phoneNormalized, email: emailTaken ? null : email, source, word },
      transaction,
    });
    if (email && !emailTaken && !row.email) await row.update({ email }, { transaction });
  } else if (email && !emailTaken) {
    await db.MarketingOptOut.create({ workspaceId, email, source, word }, { transaction });
  }
}

/**
 * A customer's marketing consent was switched by hand. Off is a STOP like any
 * other: without it only email campaigns read the box, and cart reminders and
 * review requests went on. On again lifts it: the shopper's own yes, in their
 * account, lifts any STOP of their phone; a teammate's only what a teammate
 * switched off, never what the customer asked for themselves.
 */
async function consentChanged(customer, { by }, transaction) {
  const { workspaceId, phoneNormalized } = customer;
  if (!customer.marketingConsent) {
    await recordOptOut({ workspaceId, phoneNormalized, email: addressOf(customer.email), source: by, word: 'consent' }, transaction);
  } else if (phoneNormalized) {
    await db.MarketingOptOut.destroy({ where: { workspaceId, phoneNormalized, ...(by === 'staff' ? { source: 'staff' } : {}) }, transaction });
  }
}

async function unsubscribe(workspace, token) {
  const named = readAnyToken(token, workspace.id);
  const contact = named ? await contactOf(workspace.id, named) : null;
  if (!contact) throw new AppError('INVALID_LINK', 'This link is not valid', 404);
  const email = addressOf(contact.email);
  const phoneNormalized = contact.phoneNormalized || null;
  if (!email && !phoneNormalized) return;

  await db.sequelize.transaction(async (transaction) => {
    await recordOptOut({ workspaceId: workspace.id, phoneNormalized, email, source: 'email', word: 'unsubscribe' }, transaction);
    if (phoneNormalized) {
      await db.Customer.update({ marketingConsent: false }, { where: { workspaceId: workspace.id, phoneNormalized, marketingConsent: true }, transaction });
    }
    await recordAudit({
      workspaceId: workspace.id,
      actorUserId: null,
      action: 'customer.marketing_consent.withdrawn',
      entityType: contact.entityType,
      entityId: named.id,
      metadata: { via: 'email', phoneNormalized, email },
      transaction,
    });
  });
}

const router = Router({ mergeParams: true });
router.post(
  '/marketing/unsubscribe',
  validate({ body: Joi.object({ token: Joi.string().max(500).required() }) }),
  asyncHandler(async (req, res) => {
    // A campaign email's link (emailCampaigns/campaignTokens.js, `c1.`): its own token, same page.
    const campaigns = require('../emailCampaigns/campaignTokens');
    if (env.emailCampaigns.enabled && campaigns.isCampaignToken(req.body.token)) {
      await require('../emailCampaigns/campaignUnsubscribe').unsubscribeByToken(req.body.token, { workspaceId: req.publicWorkspace.id, via: 'link' });
    } else {
      await unsubscribe(req.publicWorkspace, req.body.token);
    }
    res.json({ ok: true, storeName: req.publicWorkspace.name });
  })
);

module.exports = { router, tokenFor, readToken, linkFor, linkForSubject, consentChanged, unsubscribe };
