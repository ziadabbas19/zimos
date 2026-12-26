'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const env = require('../../config/env');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { assistantLimiter } = require('../../core/middleware/rateLimiters');
const { AppError } = require('../../core/errors/AppError');
const { ask, MAX_TURNS, MAX_QUESTION, MAX_ANSWER } = require('./assistantService');

// Mounted at /api/v1/workspaces/:workspaceId/assistant. Any member may ask:
// what the answer can draw on is what their own permissions open (storeTools.js).
const router = Router({ mergeParams: true });

/** Off (ASSISTANT_ENABLED), the route answers 404. */
const whenOn = (req, res, next) => (env.assistant.enabled ? next() : next(new AppError('FEATURE_UNAVAILABLE', 'This feature is not available', 404)));

router.post(
  '/',
  whenOn,
  authenticate,
  resolveTenant,
  assistantLimiter,
  validate({
    params: Joi.object({ workspaceId: Joi.string().uuid().required() }),
    body: Joi.object({
      question: Joi.string().trim().min(1).max(MAX_QUESTION).required(),
      // The conversation so far, oldest first: nothing of it is kept here.
      history: Joi.array()
        .items(Joi.object({ from: Joi.string().valid('me', 'bot').required(), text: Joi.string().trim().min(1).max(MAX_ANSWER).required() }))
        .max(MAX_TURNS)
        .default([]),
      locale: Joi.string().valid('ar', 'en').default('ar'),
      // The dashboard page they are on, and the guides whose pages are switched on there.
      page: Joi.string().max(300).pattern(/^\/[\w\-/]*$/).default('/'),
      guides: Joi.array().items(Joi.string().max(60)).max(200).default([]),
    }),
  }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ answer: await ask(req, req.body) });
  })
);

module.exports = router;
