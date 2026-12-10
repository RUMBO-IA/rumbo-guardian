# RUMBO Code Mode + Docker WSL2 Sandbox V1

**Status:** experimental, isolated feature branch, draft pull request. Not approved for production.

## Purpose

Apply the Code Mode pattern to RUMBO's governed tool runtime without replacing the existing dispatcher, authorization checks, replay controls, or evidence receipts.

The integration has four parts:

- `agent-code-mode-v1.js`: schema-on-demand tool descriptions and strict input validation.
- `docker-sandbox-adapter-v1.js`: runs generated JavaScript inside a pinned Docker container on Docker Desktop's WSL2 Linux VM.
- `docker-code-mode-runtime-v1.js`: composes the Code Mode runtime with the sandbox and pins the adapter ID as trusted.
- The existing dispatcher remains the only path to provider/tool effects. The sandbox receives only a bounded JSON-lines RPC bridge.

## Execution boundary

The adapter uses the official Node image pinned by immutable digest:

`node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694`

The adapter resolves the selected local Docker endpoint once (explicit `dockerHost` option, `DOCKER_CONTEXT`, `DOCKER_HOST`, or the active Docker context) and pins it for the lifetime of the adapter. All Docker CLI operations and the attached `docker start -ai` stream use that same explicit endpoint. Only Windows named pipes under `npipe:////./pipe/` and absolute local Unix socket paths under `unix:///` are accepted; remote named-pipe authorities, Unix URI authorities, TCP, and SSH endpoints are rejected before daemon reconciliation or container creation. The adapter records the Docker Engine ID during attestation and checks it before subsequent Docker operations and before orphan reconciliation. If the endpoint becomes unreachable or the Engine ID changes, it fails closed without reconciling or deleting containers on a replacement daemon.

Every execution creates a new container. Before starting it, the host inspects the container configuration and rejects any mismatch. The runtime probe also verifies:

- Docker Desktop Linux engine on a WSL2 kernel.
- Network mode `none`; only loopback is visible inside the container.
- Read-only container root filesystem and a bounded `/tmp` tmpfs mounted `noexec,nosuid,nodev`.
- Non-root UID/GID `65532:65532`.
- All Linux capabilities dropped; `no-new-privileges` enabled.
- A seccomp filter is active (`Seccomp: 2`). The exact filter ruleset is not fingerprinted by this adapter.
- Private PID namespace, no host bind mounts, no devices, no Docker socket.
- Bounded memory, CPU, process count, shared memory, open files, execution time, and output size.
- Docker logging driver `none`, verified from the inspected `HostConfig.LogConfig` with empty options. The RPC protocol continues over the attached `docker start -ai` stream; no daemon log-driver retention is used for sandbox stdout/stderr.

The container has no host filesystem mounts and receives no host environment variables, API keys, provider credentials, proxy credentials, or Docker socket. At creation, the host compares the effective container environment byte-for-byte with the pinned image's environment and rejects proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, and `FTP_PROXY`). It receives only the code request and a serialized tool-name/effect list.

## Mediated tool calls

The sandbox cannot connect to providers directly because its network is disabled. It can request only two host RPC operations:

- `describeToolJson`: retrieve the schema for one registered tool.
- `invokeToolJson`: submit a proposal to the existing Code Mode/dispatcher boundary.

Every invocation passes through a host dispatcher. The Guardian-specific adapter currently registers only the four MCP contract tools explicitly annotated read-only, non-destructive, and closed-world, and calls the existing `tools/call` handler in-process. It has no write path. It does not replace `agent-tool-dispatcher-v4`; any future writable tool must use that authorized dispatcher and its replay/effect controls. The adapter also bounds total RPC calls, schema lookups, and tool calls per execution. Unknown methods, malformed protocol messages, output overflow, duplicate IDs, and timeouts fail closed. A single process-wide Code Mode admission gate rejects concurrent requests before Docker attestation; the adapter also serializes probes and refuses new attestations while an execution or late host call remains active. At deadline, pending host-call IDs are included in the failure reason, and the adapter retains its execution lock until those calls settle.

Tool argument schemas must be explicit top-level object schemas with unknown top-level fields rejected (or validated by a declared `additionalProperties` schema). Nested object schemas must explicitly reject, explicitly allow, or validate additional fields; an omitted policy fails closed. Arrays require an item schema. Unsupported schema keywords are rejected rather than silently ignored.

## Cleanup and quarantine

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:269303fb6d688ef6ffdedb31c1234f35561c3ea71b72b06f63a21c93e2860dde -->

Every probe and execution container is labelled `org.rumbo.guardian.code-mode.managed=true` and with the adapter identity. If two bounded removal attempts fail, the adapter retains that exact container name in a quarantine capped at one orphan. Before another `attest` or `run`, it enumerates Docker container names and recognises only the sandbox's reserved `rumbo-code-<24 hex>` and `rumbo-attest-<24 hex>` names. A quarantined name is removed only after the daemon confirms it exists; if it is absent, the in-memory quarantine is cleared. Any matching residual not owned by the current adapter instance causes fail-closed admission, including after a host-process restart; it is not deleted automatically. For manual recovery, identify the endpoint pinned by the adapter and the Engine ID it recorded during attestation. Clear `DOCKER_CONTEXT` from the recovery shell and explicitly set `--host "<pinned-endpoint>"` on every recovery command. Run `docker --host "<pinned-endpoint>" info --format '{{.ID}}'` and confirm the ID matches before listing residuals with `docker --host "<pinned-endpoint>" ps -a --filter label=org.rumbo.guardian.code-mode.managed=true`. Manually inspect unknown residuals on that endpoint. Confirm the Engine ID again before removing a verified residual with `docker --host "<pinned-endpoint>" rm -f "<container-name>"`. Stop if the endpoint or expected ID is unknown, the daemon is unreachable, or its ID differs. If Docker cannot enumerate containers or reconcile a known quarantine, admission fails closed.

<!-- /coderabbit-ai-generated:v1 -->

## Attestation semantics

The adapter runs a fresh, non-user-code probe and signs the observed policy evidence with an in-process HMAC key. The runtime verifies that signature, nonce, adapter identity, pinned image, and policy digest before accepting execution.

This is **host-side integrity evidence**, not hardware attestation, a remote attestation service, or a trust anchor independent of the host process. A compromised Windows host, Docker daemon, WSL2 kernel, or adapter process can defeat this boundary.

## Security limitations

- Containers share the WSL2 Linux kernel. This is not gVisor, Kata Containers, or a separate VM per execution; kernel vulnerabilities remain in scope.
- The adapter does not rely on AppArmor because an enforcing AppArmor profile was not established in the inspected environment.
- Seccomp filter presence, capability dropping, read-only root, no network, no mounts, and WSL2 VM separation provide defense in depth, not a mathematical guarantee against kernel escape. The adapter verifies that seccomp is active, but does not attest the exact filter ruleset.
- The local integration test exercises Guardian's existing `analyze_url`, `explain_signal`, and `verify_ledger` MCP tools through the real `tools/call` handler, inside the Docker sandbox. It does not call live providers or use credentials, and does not prove compatibility with every external MCP server.
- The application must supply a complete, trusted tool catalog whose names and effects exactly match the dispatcher. Missing or mismatched definitions fail at construction.
- Do not pass secrets in generated code or tool arguments. Credentials must remain in host-side connectors and dispatcher implementations.

## Verification

Run unit and composition tests:

```powershell
node tests/agent-code-mode-v1.test.js
node tests/docker-sandbox-adapter-v1.test.js
node tests/docker-code-mode-runtime-v1.test.js
```

Run the real local Docker Desktop/WSL2 smoke test (requires the pinned image to be present; it does not call a live provider):

```powershell
npm run test:docker-sandbox
```

The integration smoke test checks schema discovery, a mediated synthetic tool call, non-root execution, loopback-only networking, read-only root, writable bounded tmpfs, and absence of the Docker socket.

## Promotion gate

Keep this feature in Draft until all repository CI checks pass and an independent security review examines:

1. Docker/WSL2 threat model and container configuration.
2. RPC framing, output limits, timeout and cleanup behavior.
3. Real MCP schema coverage and dispatcher authorization behavior.
4. Replay/idempotency and audit receipts under concurrent and failed executions.
5. Host compromise and kernel escape assumptions.

No production deployment, merge to `main`, paid service, or credential transfer is part of this change.
