'use strict';

const db = require('../../db/models');
const { AppError } = require('../../core/errors/AppError');

/**
 * What an assistant's key may carry. `mcp` marks it: only a key made for an
 * assistant opens /mcp, so one minted for a warehouse or a till never becomes
 * an assistant's by being pasted somewhere. The others say which tools it
 * gets (mcpTools.js). None deletes anything, and none reads customers.
 */
const MCP_SCOPE = 'mcp';
const ASSISTANT_SCOPES = [
  'products:read',
  'products:create',
  'products:update',
  'categories:read',
  'categories:create',
  'store:edit',
  'store:publish',
  'analytics:read',
  'orders:read',
];

// Connected at once. An assistant connected again gets a new key, so this also catches a forgotten pile.
const MAX_ASSISTANTS = 20;

async function assertRoomForAssistant(workspaceId) {
  const live = await db.ApiKey.count({ where: { workspaceId, revokedAt: null, scopes: { [db.Sequelize.Op.contains]: [MCP_SCOPE] } } });
  if (live >= MAX_ASSISTANTS) {
    throw new AppError('ASSISTANT_LIMIT', `A store may have ${MAX_ASSISTANTS} assistants connected. Disconnect one first.`, 409);
  }
}

module.exports = { MCP_SCOPE, ASSISTANT_SCOPES, MAX_ASSISTANTS, assertRoomForAssistant };
