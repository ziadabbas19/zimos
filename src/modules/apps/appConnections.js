'use strict';

const db = require('../../db/models');
const { PERMISSIONS: P } = require('../../core/security/permissions');
const carriers = require('../shipping/carriers');
const gateways = require('../payments/gateways');
const carrierAccounts = require('../shipping/carrierAccountService');
const gatewayAccounts = require('../payments/gatewayAccountService');
const { MCP_SCOPE } = require('../mcp/mcpAccess');

/**
 * What the store is connected to, for the app library: one word per app, in
 * one answer, instead of the library asking six screens' endpoints for lists
 * it only counts. The connections themselves stay where they always were
 * (carrier_accounts, tracking_pixels …) and are made and removed by their own
 * modules; nothing is kept here.
 *
 *   connected  working
 *   paused     the merchant switched it off
 *   attention  it stopped by itself: a refused key, an address that only fails
 *
 * An app's key is its kind and its code: "courier:bosta", "pixel:meta".
 */
const CONNECTED = 'connected';
const PAUSED = 'paused';
const ATTENTION = 'attention';

/** Several rows of one app (two Meta pixels): what went wrong shows first, then what works. */
const RANK = { [ATTENTION]: 2, [CONNECTED]: 1, [PAUSED]: 0 };

/** Which app a webhook address belongs to. An address of none of them is the merchant's own system. */
const WEBHOOK_HOSTS = [
  ['google-sheets', /^script\.google\.com$/],
  ['zapier', /(^|\.)zapier\.com$/],
  ['make', /(^|\.)(make|integromat)\.com$/],
  ['n8n', /(^|[.-])n8n([.-]|$)/],
];

function webhookApp(url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // Kept as the merchant's own.
  }
  const found = WEBHOOK_HOSTS.find(([, pattern]) => pattern.test(host));
  return found ? found[0] : 'custom';
}

async function couriers(workspaceId, add) {
  const [adapters, accounts] = await Promise.all([
    carriers.adaptersFor(workspaceId),
    db.CarrierAccount.findAll({ where: { workspaceId }, attributes: ['carrierCode', 'status'] }),
  ]);
  for (const account of accounts) add(`courier:${account.carrierCode}`, account.status === 'active' ? CONNECTED : ATTENTION);
  // A server without its credentials key connects none (503), so none is offered.
  return carrierAccounts.isConfigured() ? adapters.map(({ code, name }) => ({ code, name })) : [];
}

async function paymentGateways(workspaceId, add) {
  const accounts = await db.PaymentGatewayAccount.findAll({ where: { workspaceId }, attributes: ['providerCode', 'status'] });
  for (const account of accounts) add(`gateway:${account.providerCode}`, account.status === 'active' ? CONNECTED : ATTENTION);
  if (!gatewayAccounts.isConfigured()) return [];
  return gateways
    .listAdapters()
    .filter((adapter) => gateways.isOfferedTo(adapter.code, { id: workspaceId }))
    .map(({ code, name }) => ({ code, name }));
}

async function manualPayments(workspaceId, add) {
  const rows = await db.StorePaymentMethod.findAll({ where: { workspaceId }, attributes: ['kind', 'active'] });
  for (const row of rows) add(`manual:${row.kind}`, row.active ? CONNECTED : PAUSED);
}

async function pixels(workspaceId, add) {
  const rows = await db.TrackingPixel.findAll({ where: { workspaceId }, attributes: ['platform', 'isActive', 'capiEnabled', 'lastError'] });
  for (const row of rows) add(`pixel:${row.platform}`, !row.isActive ? PAUSED : row.capiEnabled && row.lastError ? ATTENTION : CONNECTED);
}

async function whatsapp(workspaceId, add) {
  const row = await db.WorkspaceIntegration.findOne({ where: { workspaceId, provider: 'whatsapp_cloud' }, attributes: ['status'] });
  if (row) add('whatsapp:cloud', row.status === 'connected' ? CONNECTED : ATTENTION);
}

async function webhooks(workspaceId, add) {
  const rows = await db.WebhookEndpoint.findAll({ where: { workspaceId }, attributes: ['url', 'isActive', 'disabledAt', 'failingSince'] });
  for (const row of rows) add(`webhook:${webhookApp(row.url)}`, row.disabledAt || (row.isActive && row.failingSince) ? ATTENTION : row.isActive ? CONNECTED : PAUSED);
}

/** Which assistant a key marked `mcp` belongs to: by the name it registered itself with (modules/mcp/mcpOauth). */
function assistantApp(name) {
  if (/claude|anthropic/i.test(name)) return 'claude';
  return /chatgpt|openai/i.test(name) ? 'chatgpt' : 'other';
}

/** Assistants and plain API keys: the only trace of either is a live key. */
async function keys(workspaceId, add) {
  const rows = await db.ApiKey.findAll({ where: { workspaceId, revokedAt: null }, attributes: ['name', 'scopes'], raw: true });
  for (const row of rows) add((row.scopes || []).includes(MCP_SCOPE) ? `assistant:${assistantApp(row.name)}` : 'api:key', CONNECTED);
}

/**
 * `tenant`: each part is read only for a member whose role its own screen
 * lets in; the others are left out, and the library shows those apps without
 * a state. `couriers` and `gateways`: which ones this server offers the store.
 */
async function connectionsFor(tenant) {
  const { workspaceId } = tenant;
  const connections = {};
  const add = (key, state) => {
    if (!(key in connections) || RANK[state] > RANK[connections[key]]) connections[key] = state;
  };
  const allowed = (...permissions) => permissions.some((permission) => tenant.hasPermission(permission));
  const [offeredCouriers, offeredGateways] = await Promise.all([
    allowed(P.SHIPPING_MANAGE, P.ORDERS_MANAGE) ? couriers(workspaceId, add) : null,
    allowed(P.WORKSPACE_MANAGE) ? paymentGateways(workspaceId, add) : null,
    allowed(P.WORKSPACE_MANAGE) ? manualPayments(workspaceId, add) : null,
    allowed(P.WORKSPACE_MANAGE) ? pixels(workspaceId, add) : null,
    allowed(P.WORKSPACE_MANAGE) ? whatsapp(workspaceId, add) : null,
    allowed(P.WEBHOOKS_MANAGE) ? webhooks(workspaceId, add) : null,
    allowed(P.API_KEYS_MANAGE) ? keys(workspaceId, add) : null,
  ]);
  return { connections, couriers: offeredCouriers, gateways: offeredGateways };
}

module.exports = { connectionsFor, webhookApp };
