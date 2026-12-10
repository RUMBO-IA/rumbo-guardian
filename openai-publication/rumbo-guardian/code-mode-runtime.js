'use strict';
const Contract = require('./mcp-contract.js');
const { createDockerCodeModeRuntime } = require('../../docker-code-mode-runtime-v1.js');
const { validateSchemaValue } = require('../../agent-code-mode-v1.js');

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
}
function normalizeInputSchema(schema, root = true) {
  if (!isRecord(schema)) throw new Error('mcp_input_schema_invalid');
  const out = { ...schema };
  if (out.type === 'object' && out.additionalProperties === undefined) {
    out.additionalProperties = root ? false : true;
  }
  if (isRecord(out.properties)) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([key, child]) => [key, normalizeInputSchema(child, false)]));
  }
  if (isRecord(out.items)) out.items = normalizeInputSchema(out.items, false);
  if (isRecord(out.additionalProperties)) out.additionalProperties = normalizeInputSchema(out.additionalProperties, false);
  return out;
}
function deny(stage, reason) {
  return { decision: 'DENY', stage, reason, executed: false, invocationAttempted: false, effectOutcome: 'NOT_ATTEMPTED', receipt: null };
}
function createReadOnlyMcpDispatcher() {
  const definitions = new Map();
  const toolCatalog = Contract.tools.map(tool => {
    if (!tool || typeof tool.name !== 'string' || !tool.annotations ||
        tool.annotations.readOnlyHint !== true || tool.annotations.openWorldHint !== false ||
        tool.annotations.destructiveHint !== false) {
      throw new Error('guardian_mcp_contract_not_strictly_read_only');
    }
    if (definitions.has(tool.name)) throw new Error('guardian_mcp_duplicate_tool');
    const normalized = normalizeInputSchema(tool.inputSchema, true);
    if (normalized.type !== 'object' || normalized.additionalProperties !== false) {
      throw new Error('guardian_mcp_tool_arguments_must_be_closed');
    }
    definitions.set(tool.name, tool);
    return {
      name: tool.name,
      effect: 'read',
      title: tool.title,
      description: tool.description,
      annotations: tool.annotations,
      inputSchema: normalized,
      outputSchema: tool.outputSchema
    };
  });
  const listTools = () => toolCatalog.map(tool => Object.freeze({ name: tool.name, effect: tool.effect }));
  const dispatch = async proposal => {
    if (!isRecord(proposal) || typeof proposal.tool !== 'string' ||
        !isRecord(proposal.action) || proposal.action.effect !== 'read' ||
        typeof proposal.action.id !== 'string' || !proposal.action.id ||
        !isRecord(proposal.input)) {
      return deny('mcp_proposal_validation', 'read_only_mcp_proposal_required');
    }
    const definition = definitions.get(proposal.tool);
    if (!definition) return deny('mcp_tool_lookup', 'unknown_read_only_mcp_tool');
    const catalogEntry = toolCatalog.find(tool => tool.name === proposal.tool);
    const schemaError = validateSchemaValue(proposal.input, catalogEntry.inputSchema, '$input');
    if (schemaError) return deny('mcp_schema_validation', schemaError);
    let response;
    try {
      response = await Contract.handleMcpRequest({
        jsonrpc: '2.0',
        id: proposal.action.id,
        method: 'tools/call',
        params: { name: proposal.tool, arguments: proposal.input }
      });
    } catch {
      return { ...deny('mcp_tool_error', 'mcp_host_call_failed'), executed: true, invocationAttempted: true, effectOutcome: 'FAILED' };
    }
    if (!response || response.error || !response.result) {
      return { ...deny('mcp_protocol_error', 'invalid_mcp_tool_response'), executed: true, invocationAttempted: true, effectOutcome: 'FAILED' };
    }
    if (response.result.isError === true) {
      return { ...deny('mcp_tool_error', 'mcp_tool_reported_error'), executed: true, invocationAttempted: true, effectOutcome: 'FAILED' };
    }
    if (!isRecord(response.result.structuredContent)) {
      return { ...deny('mcp_result_validation', 'structured_mcp_result_required'), executed: true, invocationAttempted: true, effectOutcome: 'FAILED' };
    }
    const outputSchema = toolCatalog.find(tool => tool.name === proposal.tool)?.outputSchema;
    if (outputSchema) {
      const schemaError = validateSchemaValue(response.result.structuredContent, outputSchema, '$output', 0, { allowUnconstrained: true });
      if (schemaError) {
        return { ...deny('mcp_result_validation', 'mcp_output_schema_invalid:' + schemaError), executed: true, invocationAttempted: true, effectOutcome: 'FAILED' };
      }
    }
    return {
      decision: 'ALLOW',
      stage: 'executed',
      executed: true,
      invocationAttempted: true,
      effectOutcome: 'SUCCEEDED',
      receipt: {
        tool: proposal.tool,
        effect: 'read',
        actionId: proposal.action.id,
        protocolVersion: Contract.PROTOCOL_VERSION
      },
      data: response.result.structuredContent
    };
  };
  return Object.freeze({
    dispatcher: Object.freeze({ listTools, dispatch }),
    toolCatalog: Object.freeze(toolCatalog)
  });
}
function createGuardianReadOnlyCodeModeRuntime(options = {}) {
  const { dispatcher, toolCatalog } = createReadOnlyMcpDispatcher();
  return createDockerCodeModeRuntime({
    dispatcher,
    toolCatalog,
    sandboxOptions: options.sandboxOptions || {}
  });
}
module.exports = { normalizeInputSchema, createReadOnlyMcpDispatcher, createGuardianReadOnlyCodeModeRuntime };