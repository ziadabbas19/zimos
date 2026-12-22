'use strict';

const asyncHandler = require('express-async-handler');
const service = require('./disputeService');

const wid = (req) => req.tenant.workspaceId;

// --- /workspaces/:workspaceId/payment-disputes -------------------------------

const list = asyncHandler(async (req, res) => {
  res.json(await service.list(wid(req), req.query));
});

const get = asyncHandler(async (req, res) => {
  res.json({ dispute: await service.get(wid(req), req.params.disputeId) });
});

const create = asyncHandler(async (req, res) => {
  res.status(201).json({ dispute: await service.create(wid(req), req.body, req) });
});

const update = asyncHandler(async (req, res) => {
  res.json({ dispute: await service.update(wid(req), req.params.disputeId, req.body, req) });
});

module.exports = { list, get, create, update };
