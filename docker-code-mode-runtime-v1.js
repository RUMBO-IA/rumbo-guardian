'use strict';
const { createCodeModeRuntime } = require('./agent-code-mode-v1.js');
const { createDockerSandboxAdapter } = require('./docker-sandbox-adapter-v1.js');

function createDockerCodeModeRuntime(options = {}) {
  if (!options.dispatcher || !Array.isArray(options.toolCatalog)) {
    throw new Error('dispatcher_and_tool_catalog_required');
  }
  const sandbox = createDockerSandboxAdapter(options.sandboxOptions || {});
  const runtime = createCodeModeRuntime({
    dispatcher: options.dispatcher,
    toolCatalog: options.toolCatalog,
    sandboxAdapter: sandbox.adapter,
    trustedSandboxAdapterIds: [sandbox.adapter.id],
    verifySandboxAttestation: sandbox.verifyAttestation
  });
  return Object.freeze({
    ...runtime,
    sandboxAdapterId: sandbox.adapter.id,
    sandboxImage: sandbox.imageRef,
    sandboxPolicy: sandbox.policy
  });
}

module.exports = { createDockerCodeModeRuntime };