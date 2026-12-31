'use strict';

const crypto = require('crypto');
const asyncHandler = require('express-async-handler');
const db = require('../../db/models');
const { IdempotencyKeyReplayError, AppError } = require('../errors/AppError');

// A request still "processing" after this long died with its process: no answer is coming.
const ABANDONED_MS = 5 * 60 * 1000;

/**
 * Whether an answer is kept for the next request with the key. A failure of
 * ours (500 and up) is not, nor is being asked for the phone code (428): the
 * same request may go through the next time.
 */
const isFinal = (status) => status < 500 && status !== 428;

function hashBody(body) {
  return crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex');
}

/**
 * Requires an Idempotency-Key header. Inserts a row into idempotency_keys
 * (unique on workspace_id + scope + key) before running the handler, so only
 * the request that wins the insert race executes; the rest wait for and
 * replay its stored response. Reusing a key with a different body is
 * rejected rather than replaying a mismatched response. A request that failed
 * on our side leaves its key open: the same request sent again runs.
 *
 * Unless it had already saved its order: createOrder writes the order's id on
 * the key's row in its own transaction (`req.idempotencyKeyId`), so a failure
 * after that, or a process that died before answering, is answered with that
 * order by `answerFor(req, orderId)`, never with a second one. Null from it
 * runs the request again.
 */
function idempotent(scope, { answerFor = null } = {}) {
  return (handler) =>
    asyncHandler(async (req, res, next) => {
      const key = req.headers['idempotency-key'];
      if (!key) {
        throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required', 400);
      }
      const workspaceId = req.tenant.workspaceId;
      const requestHash = hashBody(req.body);

      let record;
      try {
        record = await db.IdempotencyKey.create({
          workspaceId,
          scope,
          key,
          requestHash,
          status: 'processing',
        });
      } catch (err) {
        if (err.name !== 'SequelizeUniqueConstraintError') throw err;

        // Someone already claimed this key. Poll briefly for completion
        // (handles the case where the winning request is still in flight),
        // then either replay its response or reject a payload mismatch.
        const existing = await pollForCompletion(workspaceId, scope, key);

        // The unique-constraint violation means someone claimed this key, but
        // the row can be gone by the time we poll (e.g. the winner's
        // transaction was rolled back by a deadlock). Nothing to replay —
        // ask the client to retry rather than dereferencing a null row.
        if (!existing) {
          throw new AppError('IDEMPOTENCY_KEY_IN_PROGRESS', 'Request with this key is still being processed', 409);
        }

        if (existing.requestHash !== requestHash) {
          throw new IdempotencyKeyReplayError();
        }
        if (existing.status === 'completed') {
          return res.status(existing.responseStatus).json(existing.responseBody);
        }
        record = await claimAgain(existing);
        // Still processing after the poll window — ask the client to retry
        // rather than double-executing or hanging indefinitely.
        if (!record) throw new AppError('IDEMPOTENCY_KEY_IN_PROGRESS', 'Request with this key is still being processed', 409);
      }

      // Capture the JSON response so we can store it against this key.
      const originalJson = res.json.bind(res);
      res.json = (body) => {
        record
          .update(isFinal(res.statusCode) ? { status: 'completed', responseStatus: res.statusCode, responseBody: body } : { status: 'failed' })
          .catch(() => {});
        return originalJson(body);
      };

      const orderId = record.responseBody && record.responseBody.orderId;
      const made = orderId && answerFor ? await answerFor(req, orderId) : null;
      if (made) return res.status(201).json(made);

      req.idempotencyKeyId = record.id;
      // A refusal it throws is answered by the error handler, through the same res.json.
      await handler(req, res, next);
    });
}

/** Takes over a key whose request failed or died: only one of the requests asking gets it; null for the others. */
async function claimAgain(row) {
  const abandoned = row.status === 'processing' && Date.now() - new Date(row.updatedAt).getTime() > ABANDONED_MS;
  if (row.status !== 'failed' && !abandoned) return null;
  const [taken] = await db.IdempotencyKey.update({ status: 'processing' }, { where: { id: row.id, status: row.status, updatedAt: row.updatedAt } });
  return taken ? row.reload() : null;
}

async function pollForCompletion(workspaceId, scope, key, attempts = 10, delayMs = 150) {
  for (let i = 0; i < attempts; i++) {
    const row = await db.IdempotencyKey.findOne({ where: { workspaceId, scope, key } });
    if (row && row.status !== 'processing') return row;
    if (i === attempts - 1) return row;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

module.exports = { idempotent };
