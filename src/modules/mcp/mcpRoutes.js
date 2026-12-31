'use strict';

const { Router } = require('express');
const Joi = require('joi');
const asyncHandler = require('express-async-handler');
const env = require('../../config/env');
const validate = require('../../core/middleware/validate');
const { authenticate } = require('../../core/middleware/authenticate');
const { resolveTenant } = require('../../core/middleware/tenantContext');
const { requirePermission } = require('../../core/middleware/rbac');
const { mcpOauthLimiter } = require('../../core/middleware/rateLimiters');
const { PERMISSIONS } = require('../../core/security/permissions');
const { AppError } = require('../../core/errors/AppError');
const { requirePlanFeature } = require('../billing/planFeatureGate');
const { setAssistantScopes } = require('../apiKeys/apiKeyService');
const { authenticateApiKey, apiKeyLimiter, requireScope } = require('../apiKeys/apiKeyAuth');
const { MCP_SCOPE, ASSISTANT_SCOPES } = require('./mcpAccess');
const { handleMessage } = require('./mcpServer');
const oauth = require('./mcpOauth');

/** Off (MCP_ENABLED), every route here answers 404. */
const whenOn = (req, res, next) => (env.mcp.enabled ? next() : next(new AppError('FEATURE_UNAVAILABLE', 'This feature is not available', 404)));

// ───────────────────────────── the server ─────────────────────────────
// Mounted at /api/v1/mcp: the one address an assistant is given.

const server = Router();
server.use(whenOn);

/** A refusal for want of a key says where to ask for one: this is how an assistant finds the OAuth endpoints. */
const challenge = (err, req, res, next) => {
  if (err.statusCode === 401) {
    const metadata = `${env.appUrl.replace(/\/$/, '')}/.well-known/oauth-protected-resource/api/${env.apiVersion}/mcp`;
    res.set('WWW-Authenticate', `Bearer resource_metadata="${metadata}"`);
  }
  next(err);
};

server.post(
  '/',
  authenticateApiKey,
  requireScope(MCP_SCOPE),
  apiKeyLimiter,
  asyncHandler(async (req, res) => {
    const answer = await handleMessage(req.body, req);
    res.set('Cache-Control', 'no-store');
    if (!answer) return res.status(202).end();
    return res.status(answer.error && answer.error.code === -32600 ? 400 : 200).json(answer);
  }),
  challenge
);
// No stream to listen to and no session to end: said outright, as the protocol asks.
server.all('/', (req, res) => res.set('Allow', 'POST').status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Send messages with POST' } }));

// OAuth clients read { error }, not our own error shape.
const oauthAnswer = (err, req, res, next) => (err.oauth ? res.status(err.statusCode).json({ error: err.oauth, error_description: err.message }) : next(err));

server.post('/oauth/register', mcpOauthLimiter, (req, res) => res.status(201).json(oauth.registerClient(req.body || {})), oauthAnswer);
server.post(
  '/oauth/token',
  mcpOauthLimiter,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await oauth.exchangeCode(req.body || {}, req));
  }),
  oauthAnswer
);

// ───────────────────────────── discovery ─────────────────────────────
// Mounted at /.well-known. Off, the paths answer as they did before.

const wellKnown = Router();
const ifOn = (req, res, next) => (env.mcp.enabled ? next() : next('router'));
wellKnown.use(ifOn);
wellKnown.get(['/oauth-protected-resource', `/oauth-protected-resource/api/${env.apiVersion}/mcp`], (req, res) => res.json(oauth.protectedResource()));
wellKnown.get('/oauth-authorization-server', (req, res) => res.json(oauth.authorizationServer()));

// ───────────────────────────── the dashboard ─────────────────────────────
// Mounted at /api/v1/workspaces/:workspaceId/mcp. An assistant is an API key
// (apiKeys/apiKeyRoutes lists and revokes it), so this takes the same
// permission and, to connect one, the same plan feature.

const staff = Router({ mergeParams: true });
staff.use(whenOn, authenticate, resolveTenant, requirePermission(PERMISSIONS.API_KEYS_MANAGE));

const params = Joi.object({ workspaceId: Joi.string().uuid().required() });
const clientId = Joi.string().max(8000).required();
const redirectUri = Joi.string().max(1000).required();
const scopes = Joi.array().items(Joi.string().valid(...ASSISTANT_SCOPES)).min(1).unique().required();

staff.get('/', validate({ params }), (req, res) => res.json({ url: oauth.mcpUrl(), scopes: ASSISTANT_SCOPES }));
staff.get('/client', validate({ params, query: Joi.object({ clientId, redirectUri }) }), (req, res) =>
  res.json({ client: oauth.describeClient(req.query.clientId, req.query.redirectUri) })
);
staff.post(
  '/allow',
  validate({
    params,
    body: Joi.object({
      clientId,
      redirectUri,
      // SHA-256, base64url: the only kind we say we take.
      codeChallenge: Joi.string().pattern(/^[A-Za-z0-9_-]{43}$/).required(),
      state: Joi.string().max(2000).allow('').optional(),
      scopes,
    }),
  }),
  requirePlanFeature('api_access'),
  asyncHandler(async (req, res) => res.status(201).json(await oauth.allow(req.tenant.workspaceId, req.body, req)))
);
// Like disconnecting, changing access works on every plan.
staff.patch(
  '/assistants/:keyId',
  validate({ params: params.keys({ keyId: Joi.string().uuid().required() }), body: Joi.object({ scopes }) }),
  asyncHandler(async (req, res) => res.json({ apiKey: await setAssistantScopes(req.tenant.workspaceId, req.params.keyId, req.body.scopes, req) }))
);

module.exports = { server, wellKnown, staff };
