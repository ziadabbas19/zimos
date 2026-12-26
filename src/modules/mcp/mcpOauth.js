'use strict';

const crypto = require('crypto');
const db = require('../../db/models');
const env = require('../../config/env');
const { AppError, ValidationError } = require('../../core/errors/AppError');
const { createKey } = require('../apiKeys/apiKeyService');
const { assertRoomForAssistant, ASSISTANT_SCOPES, MCP_SCOPE } = require('./mcpAccess');

/**
 * Connecting an assistant with a press instead of a copied key (OAuth 2.1:
 * authorization code + PKCE, for public clients). Claude or ChatGPT is given
 * the server's address only; it finds these endpoints itself, sends the
 * merchant to the dashboard's /connect/assistant to choose the store and what
 * it may do, and trades the code it comes back with for a key.
 *
 * That key is an ordinary workspace API key (apiKeys/apiKeyService): it acts
 * as the teammate who pressed Allow, sits in Settings → Developers with the
 * others, and stops the moment it is revoked there. Nothing here is a second
 * kind of session.
 *
 * Registering costs nothing and keeps nothing: the client id IS the
 * registration (its name and return addresses), signed by us.
 */

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECT_URIS = 5;
// Desktop editors take the answer back on an address of their own.
const APP_SCHEMES = new Set(['cursor:', 'vscode:', 'vscode-insiders:', 'windsurf:', 'claude:']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
const sign = (payload) => crypto.createHmac('sha256', env.jwt.accessSecret).update(`mcp-client:${payload}`).digest('base64url');

/** An OAuth error, answered as { error, error_description } (mcpRoutes): clients read the word. */
const oauthError = (error, description, status = 400) => Object.assign(new AppError('OAUTH_ERROR', description, status), { oauth: error });

const mcpUrl = () => `${env.appUrl.replace(/\/$/, '')}/api/${env.apiVersion}/mcp`;

/** https anywhere, http on the member's own machine, or a known editor's scheme. */
function isAllowedRedirect(uri) {
  if (typeof uri !== 'string' || uri.length > 1000) return false;
  let url;
  try {
    url = new URL(uri);
  } catch (err) {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  return APP_SCHEMES.has(url.protocol);
}

function registerClient({ client_name: name, redirect_uris: uris }) {
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every(isAllowedRedirect)) {
    throw oauthError('invalid_redirect_uri', `redirect_uris must hold 1 to ${MAX_REDIRECT_URIS} https (or local) addresses`);
  }
  // The merchant reads this name before allowing: plain letters, no hidden or direction characters.
  const clean = String(name || '').replace(/[\p{C}<>]/gu, '').trim().slice(0, 60) || 'AI assistant';
  const payload = Buffer.from(JSON.stringify({ n: clean, r: uris })).toString('base64url');
  return {
    client_id: `${payload}.${sign(payload)}`,
    client_name: clean,
    redirect_uris: uris,
    grant_types: ['authorization_code'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/** The client behind an id we signed, or null. */
function readClient(clientId) {
  const [payload, signature, extra] = String(clientId || '').split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const a = Buffer.from(signature);
  const b = Buffer.from(sign(payload));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const { n, r } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  return { name: n, redirectUris: r };
}

/** A local program listens on whichever port is free, so a loopback address matches on everything but its port (RFC 8252). */
function sameRedirect(registered, given) {
  if (registered === given) return true;
  if (!isAllowedRedirect(given)) return false;
  const a = new URL(registered);
  const b = new URL(given);
  return a.protocol === 'http:' && b.protocol === 'http:' && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/** Who is asking, for the consent screen: refused before the merchant is shown anything. */
function describeClient(clientId, redirectUri) {
  const client = readClient(clientId);
  if (!client || !client.redirectUris.some((uri) => sameRedirect(uri, redirectUri))) {
    throw new ValidationError([{ field: 'clientId', message: 'This connection link is not valid' }], 'This connection link is not valid');
  }
  const url = new URL(redirectUri);
  return { name: client.name, returnsTo: url.host || url.protocol.replace(':', ''), local: url.protocol !== 'https:' };
}

/** The merchant pressed Allow: a code for the assistant, and the address to go back to. */
async function allow(workspaceId, { clientId, redirectUri, codeChallenge, state, scopes }, req) {
  const client = describeClient(clientId, redirectUri);
  await assertRoomForAssistant(workspaceId);
  const code = crypto.randomBytes(32).toString('base64url');
  await db.McpAuthCode.destroy({ where: { expiresAt: { [db.Sequelize.Op.lt]: new Date() } } });
  await db.McpAuthCode.create({
    workspaceId,
    userId: req.user.id,
    codeHash: sha256(code),
    clientHash: sha256(clientId),
    clientName: client.name,
    redirectUri,
    codeChallenge,
    scopes: [MCP_SCOPE, ...scopes.filter((scope) => scope !== MCP_SCOPE)],
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  const back = new URL(redirectUri);
  back.searchParams.set('code', code);
  if (state) back.searchParams.set('state', state);
  back.searchParams.set('iss', env.appUrl.replace(/\/$/, ''));
  return { redirectTo: back.toString() };
}

/** The trade: a code, once, for a key. */
async function exchangeCode({ grant_type: grant, code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }, req) {
  if (grant !== 'authorization_code') throw oauthError('unsupported_grant_type', 'Only authorization_code is supported');
  if (![code, redirectUri, clientId, verifier].every((v) => typeof v === 'string' && v !== '')) {
    throw oauthError('invalid_request', 'code, redirect_uri, client_id and code_verifier are required');
  }
  const row = await db.McpAuthCode.findOne({ where: { codeHash: sha256(code) } });
  // Gone with the first try, right or wrong: the DELETE's count decides between two at once.
  const taken = row ? await db.McpAuthCode.destroy({ where: { id: row.id } }) : 0;
  const answers =
    taken === 1 &&
    row.expiresAt > new Date() &&
    row.redirectUri === redirectUri &&
    row.clientHash === sha256(clientId) &&
    crypto.createHash('sha256').update(verifier).digest('base64url') === row.codeChallenge;
  if (!answers) throw oauthError('invalid_grant', 'The code is not valid any more. Connect again.');

  const { secret } = await createKey(
    row.workspaceId,
    { name: row.clientName, scopes: row.scopes, rateLimitPerMinute: Math.min(60, env.rateLimit.max) },
    Object.assign(Object.create(req), { user: { id: row.userId } })
  );
  return { access_token: secret, token_type: 'Bearer', scope: row.scopes.join(' ') };
}

const protectedResource = () => ({
  resource: mcpUrl(),
  authorization_servers: [env.appUrl.replace(/\/$/, '')],
  scopes_supported: ASSISTANT_SCOPES,
  bearer_methods_supported: ['header'],
});

const authorizationServer = () => ({
  issuer: env.appUrl.replace(/\/$/, ''),
  authorization_endpoint: `${env.frontendUrl.replace(/\/$/, '')}/connect/assistant`,
  token_endpoint: `${mcpUrl()}/oauth/token`,
  registration_endpoint: `${mcpUrl()}/oauth/register`,
  scopes_supported: ASSISTANT_SCOPES,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  authorization_response_iss_parameter_supported: true,
});

module.exports = {
  mcpUrl,
  oauthError,
  registerClient,
  describeClient,
  allow,
  exchangeCode,
  protectedResource,
  authorizationServer,
  isAllowedRedirect,
};
