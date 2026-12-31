'use strict';

const crypto = require('crypto');
const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const { QueryTypes } = require('sequelize');
const db = require('../../db/models');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requireStoreFeature } = require('../../core/middleware/storeFeatures');
const { AuthorizationError } = require('../../core/errors/AppError');
const { DEFAULT_COMMISSION_RATE_BP } = require('./commissionPolicy');
const { createCodeInTransaction } = require('./referralCodeService');
const { totalsFor } = require('./commissionService');
const terms = require('./referralTerms');

/*
 * "Refer & earn" (STORE_FEATURES merchant_referrals): a store owner's own
 * referral code, and what it brought them.
 *
 * - It is a referral code like an agent's (origin 'merchant', migration 790)
 *   on the same ledger: a store that joins with it earns them the default
 *   commission (commissionPolicy) on every subscription payment it makes, and
 *   a person at Zimos pays it and marks it paid, in the console. The owner
 *   gets no platform role by it.
 * - The code is the account's, not the store's: the owner of three stores has
 *   one, and reads the same page from each. Only an owner opens it, since the
 *   money is theirs and not the team's.
 * - They choose nothing of it, so it waits for no review. It takes nothing
 *   off the new store's subscription.
 * - Who may enter it is checked with every other rule of entering a code
 *   (redemptionService.checkMerchantCode).
 * - Of a store that joined they read its name, when it joined, whether it is
 *   subscribed, and what it earned them; never its plan or its charges.
 * - Off, the routes answer 404 and a code already shared is refused; the
 *   stores that joined with one go on earning.
 */

const LIST_LIMIT = 20;
const CODE_TRIES = 5;
// No 0/O, 1/I/L: a code is read out over the phone.
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

const router = Router({ mergeParams: true });

const requireOwner = (req, res, next) =>
  req.tenant.hasPermission('*') ? next() : next(new AuthorizationError('Only the owner of the store can open this page'));

const ownCode = (userId, transaction) => db.ReferralCode.findOne({ where: { agentId: userId, origin: 'merchant' }, transaction });

/** NILE-4F7K: the store's address, then four letters nobody can guess. */
function codeFor(slug) {
  const name = String(slug || '').toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 12) || 'ZIMOS';
  return `${name}-${Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('')}`;
}

/** The owner's code, made the first time it is asked for. */
async function openCode(req) {
  const existing = await ownCode(req.user.id);
  if (existing) return { code: existing, created: false };
  const workspace = await db.Workspace.findByPk(req.tenant.workspaceId, { attributes: ['name', 'slug'] });
  for (let attempt = 1; ; attempt += 1) {
    const body = { code: codeFor(workspace.slug), label: `Merchant: ${workspace.name}`.slice(0, 120) };
    try {
      const code = await db.sequelize.transaction((transaction) => createCodeInTransaction(req.user.id, body, req, transaction, { merchant: true }));
      return { code, created: true };
    } catch (err) {
      const taken = err.code === 'REFERRAL_CODE_TAKEN' || err.name === 'SequelizeUniqueConstraintError';
      if (!taken) throw err;
      // Pressed twice at once: the other press made it.
      const made = await ownCode(req.user.id);
      if (made) return { code: made, created: false };
      if (attempt === CODE_TRIES) throw err;
    }
  }
}

/** What it earns: the rate, and on how many payments of a store (null: on every one). */
function shareOf(code) {
  const { commission } = terms.forCycle((code && code.terms) || terms.legacyTerms(code || {}, DEFAULT_COMMISSION_RATE_BP), 'monthly');
  return { rateBp: terms.commissionRateAt(commission, 1) || 0, payments: terms.scheduleLength(commission) };
}

function stateOf(row) {
  if (row.subscriptionStatus === 'active') return 'subscribed';
  // A renewal that is late is still in its grace: not a store that stopped.
  if (row.subscriptionStatus === 'past_due' && row.payments > 0) return 'subscribed';
  if (row.payments > 0) return 'stopped';
  return row.subscriptionStatus === 'trialing' ? 'trial' : 'joined';
}

/** The stores that entered the code, newest first, with what each has earned so far. */
async function storesOf(codeId, { limit, offset }) {
  const rows = await db.sequelize.query(
    `SELECT w.id, w.name, r.created_at AS "joinedAt", s.status AS "subscriptionStatus",
            COALESCE(e.payments, 0)::int AS payments, COALESCE(e.earned, '[]'::json) AS earned
       FROM referral_code_redemptions r
       JOIN workspaces w ON w.id = r.workspace_id
       JOIN subscriptions s ON s.id = r.subscription_id
       LEFT JOIN LATERAL (
         SELECT SUM(c.payments) AS payments, json_agg(json_build_object('currency', c.currency, 'amount', c.amount) ORDER BY c.currency) AS earned
           FROM (SELECT currency, COUNT(*) AS payments, SUM(suggested_commission)::bigint AS amount
                   FROM agent_commissions
                  WHERE code_id = r.code_id AND workspace_id = r.workspace_id AND voided_at IS NULL
                  GROUP BY currency) c
       ) e ON TRUE
      WHERE r.code_id = :codeId
      ORDER BY r.created_at DESC, r.id
      LIMIT :limit OFFSET :offset`,
    { replacements: { codeId, limit, offset }, type: QueryTypes.SELECT }
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    joinedAt: row.joinedAt,
    state: stateOf(row),
    earned: row.earned.map((e) => ({ currency: e.currency, amount: Number(e.amount) })),
  }));
}

async function read(userId, { limit = LIST_LIMIT, offset = 0 } = {}) {
  const code = await ownCode(userId);
  const share = shareOf(code);
  if (!code) return { code: null, active: false, share, totals: [], stores: [], total: 0 };
  const [totals, stores, total] = await Promise.all([
    totalsFor({ codeId: code.id }),
    storesOf(code.id, { limit, offset }),
    db.ReferralCodeRedemption.count({ where: { codeId: code.id } }),
  ]);
  return {
    code: code.code,
    active: code.active,
    share,
    // Waiting to be paid to them, and paid already. Two currencies are never added together.
    totals: totals.map(({ currency, pending, markedPaid }) => ({ currency, pending, paid: markedPaid })),
    stores,
    total,
  };
}

const list = {
  query: Joi.object({ limit: Joi.number().integer().min(1).max(100).default(LIST_LIMIT), offset: Joi.number().integer().min(0).default(0) }),
};

// Mounted at /api/v1/workspaces/:workspaceId/merchant-referrals.
router.use(requireStoreFeature('merchant_referrals'), authenticate, resolveTenant, requireOwner);
router.get('/', validate(list), asyncHandler(async (req, res) => res.json(await read(req.user.id, req.query))));
router.post(
  '/code',
  asyncHandler(async (req, res) => {
    const { created } = await openCode(req);
    res.status(created ? 201 : 200).json(await read(req.user.id));
  })
);

module.exports = { router, codeFor };
