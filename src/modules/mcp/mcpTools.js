'use strict';

/**
 * Every tool, and which of them a connection has: the key must carry the
 * tool's scope by name AND its creator's role must allow it, the same two
 * questions the public API asks (apiKeys/apiKeyAuth). A tool the connection
 * may not use is not listed, and calling it by name finds nothing.
 *
 * A tool's `input` is a Joi schema: it checks the call, and Joi writes the
 * JSON Schema the assistant reads from the same object, so the two agree.
 */
const TOOLS = [...require('./tools/store'), ...require('./tools/products'), ...require('./tools/reports')];

const described = TOOLS.map((tool) => ({
  name: tool.name,
  title: tool.title,
  description: tool.description,
  inputSchema: tool.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }),
  annotations: {
    title: tool.title,
    readOnlyHint: Boolean(tool.readOnly),
    ...(tool.readOnly ? {} : { destructiveHint: Boolean(tool.destructive) }),
    openWorldHint: false,
  },
}));

const mayUse = (req, tool) => (!tool.scope || req.apiKey.scopes.includes(tool.scope)) && (!tool.permission || req.tenant.hasPermission(tool.permission));

const listTools = (req) => described.filter((_, i) => mayUse(req, TOOLS[i]));
const toolFor = (req, name) => TOOLS.find((tool) => tool.name === name && mayUse(req, tool)) || null;

module.exports = { TOOLS, listTools, toolFor };
