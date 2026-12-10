'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { DEFAULT_IMAGE, POLICY, createDockerSandboxAdapter } = require('../docker-sandbox-adapter-v1.js');

const inheritedDockerEnvironment = new Map(['DOCKER_HOST', 'DOCKER_CONTEXT'].map(name => [name, process.env[name]]));
for (const name of inheritedDockerEnvironment.keys()) delete process.env[name];

const image = { Id: 'sha256:rumbo-image-config', RepoDigests: [DEFAULT_IMAGE], Os: 'linux', Architecture: 'amd64', Config: { Env: [] } };
const probe = {
  uid: 65532, gid: 65532, pid: 1, seccomp: '2', noNewPrivs: '1',
  capEff: '0000000000000000', externalInterfaces: [], rootReadonly: true,
  tmpWritable: true, dockerSocket: false, kernel: '6.18.33.1-microsoft-standard-WSL2',
  kernelWsl2: true
};
function containerInfo(overrides = {}) {
  return {
    Image: image.Id,
    HostConfig: {
      NetworkMode: 'none', ReadonlyRootfs: true, CapDrop: ['ALL'],
      LogConfig: { Type: 'none', Config: {} },
      SecurityOpt: ['no-new-privileges'], PidsLimit: POLICY.pidsLimit,
      Memory: POLICY.memoryBytes, MemorySwap: POLICY.memorySwapBytes,
      NanoCpus: POLICY.nanoCpus, ShmSize: POLICY.shmBytes,
      Ulimits: [{ Name: 'nofile', Soft: POLICY.nofileLimit, Hard: POLICY.nofileLimit }],
      Runtime: 'runc', Privileged: false, PidMode: '', IpcMode: 'private', CgroupnsMode: 'private', PortBindings: {},
      Binds: null, Mounts: null, Devices: [], DeviceRequests: [],
      Tmpfs: { '/tmp': POLICY.tmpfs.split(':').slice(1).join(':') }
    },
    Config: { User: POLICY.user, WorkingDir: '/tmp', Image: DEFAULT_IMAGE, Entrypoint: ['node'], Env: [...image.Config.Env] },
    Mounts: [],
    ...overrides
  };
}
function fakeExecFile(options = {}) {
  const calls = [];
  const containers = new Set(options.initialContainers || []);
  const inspectedEnvs = new Map();
  const proxyEnvByContainer = new Map();
  const execFile = (file, rawArgs, opts, callback) => {
    let host = null;
    let dockerConfig = null;
    let args = [...rawArgs];
    if (args[0] === '--config') {
      dockerConfig = args[1];
      args = args.slice(2);
    }
    if (args[0] === '--host') {
      host = args[1];
      args = args.slice(2);
    }
    calls.push({ file, args: [...args], rawArgs: [...rawArgs], dockerHost: host, dockerConfig });
    let stdout = '';
    let error = null;
    if (args[0] === 'context' && args[1] === 'show') stdout = options.contextName || 'desktop-linux';
    else if (args[0] === 'context' && args[1] === 'inspect') {
      stdout = JSON.stringify([{ Endpoints: { docker: { Host: options.contextHost || 'npipe:////./pipe/dockerDesktopLinuxEngine' } } }]);
    } else if (args[0] === 'image' && args[1] === 'inspect') stdout = JSON.stringify([image]);
    else if (args[0] === 'info') {
      const engine = options.engine || 'Docker Desktop|linux|6.18.33.1-microsoft-standard-WSL2';
      const daemonId = options.daemonId || 'rumbo-engine-a';
      if (args[2] === '{{.ID}}') stdout = daemonId;
      else if (typeof args[2] === 'string' && args[2].includes('{{.ID}}')) stdout = daemonId + '|' + engine;
      else stdout = engine;
    } else if (args[0] === 'create') {
      const nameIndex = args.indexOf('--name');
      if (nameIndex >= 0) {
        const name = args[nameIndex + 1];
        containers.add(name);
        let cliConfig = null;
        try { cliConfig = dockerConfig ? JSON.parse(fs.readFileSync(path.join(dockerConfig, 'config.json'), 'utf8')) : null; } catch {}
        const hasIsolatedProxyFreeConfig = Boolean(dockerConfig && cliConfig &&
          !Object.prototype.hasOwnProperty.call(cliConfig, 'proxies'));
        if (options.proxyConfig && !hasIsolatedProxyFreeConfig) {
          proxyEnvByContainer.set(name, 'HTTPS_PROXY=' + options.proxyConfig);
        }
      }
      stdout = 'fake-container-id';
    } else if (args[0] === 'ps' && args[1] === '-a') {
      const filterIndex = args.indexOf('--filter');
      const filter = filterIndex >= 0 ? args[filterIndex + 1] : '';
      const match = /^name=\^\/(.+)\$/.exec(filter);
      const selected = match ? [...containers].filter(name => new RegExp(match[1]).test('/' + name)) : [...containers];
      stdout = selected.join('\n');
    } else if (args[0] === 'inspect') {
      let info = containerInfo();
      if (options.bindMount) info.Mounts = [{ Type: 'bind', Source: 'C:/Users', Destination: '/host' }];
      if (options.proxyEnv) info.Config.Env = [...image.Config.Env, 'HTTPS_PROXY=http://user:pass@proxy.invalid:8080'];
      else if (proxyEnvByContainer.has(args[1])) info.Config.Env = [...image.Config.Env, proxyEnvByContainer.get(args[1])];
      inspectedEnvs.set(args[1], [...info.Config.Env]);
      if (options.policyMismatch) info.HostConfig.NetworkMode = 'bridge';
      if (options.hostPid) info.HostConfig.PidMode = 'host';
      if (options.logDriver) info.HostConfig.LogConfig.Type = options.logDriver;
      if (options.logOptions) info.HostConfig.LogConfig.Config = options.logOptions;
      stdout = JSON.stringify([info]);
    } else if (args[0] === 'start') stdout = JSON.stringify(options.probe || probe);
    else if (args[0] === 'rm' && options.rmFailure) error = new Error('simulated_rm_failure');
    else if (args[0] === 'rm') { containers.delete(args[2]); stdout = args[2] || ''; }
    else if (args[0] === 'kill') stdout = args[1] || '';
    else error = new Error('unexpected_docker_command:' + args.join(' '));
    setImmediate(() => callback(error, stdout, ''));
  };
  execFile.calls = calls;
  execFile.options = options;
  execFile.inspectedEnvs = inspectedEnvs;
  return execFile;
}
function fakeSpawn(rpcCount = 1, rpcArg = '{"tool":"mcp.echo"}') {
  const calls = [];
  const spawn = (file, args, opts) => {
    calls.push({ file, args: [...args], opts });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null; child.signalCode = null;
    child.kill = () => { if (child.exitCode !== null) return true; child.exitCode = 137; child.signalCode = 'SIGKILL'; setTimeout(() => child.emit('close', 137, 'SIGKILL'), 5); return true; };
    let input = '';
    let booted = false;
    let responseCount = 0;
    child.stdin.on('data', chunk => {
      input += chunk.toString('utf8');
      let i;
      while ((i = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, i);
        input = input.slice(i + 1);
        const msg = JSON.parse(line);
        if (!booted) {
          booted = true;
          assert.equal(msg.request.language, 'javascript');
          for (let id = 1; id <= rpcCount; id++) child.stdout.write(JSON.stringify({ type: 'rpc', id, method: 'invokeToolJson', arg: rpcArg }) + '\n');
        } else if (msg.type === 'rpc_result') {
          responseCount += 1;
          if (responseCount === rpcCount) {
            child.stdout.write(JSON.stringify({ type: 'result', result: { mediatedReply: msg.result } }) + '\n');
            setImmediate(() => { child.exitCode = 0; child.emit('close', 0, null); });
          }
        }
      }
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

(async () => {
  let passed = 0;
  const ok = () => { passed += 1; };

  assert.throws(() => createDockerSandboxAdapter({ imageRef: 'node:22-alpine' }), /pinned_by_digest/);
  ok();

  {
    const orphanName = 'rumbo-code-' + 'c'.repeat(24);
    const execFile = fakeExecFile({ initialContainers: [orphanName] });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(
      adapter.attest({ nonce: 'd'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }),
      /sandbox_orphan_container_reconciliation_required:rumbo-code-/
    );
    assert.equal(execFile.calls.filter(call => call.args[0] === 'create').length, 0);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const { adapter, verifyAttestation } = createDockerSandboxAdapter({ execFile });
    const att = await adapter.attest({ nonce: 'a'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    assert.equal(verifyAttestation(att, { nonce: 'a'.repeat(64) }), true);
    assert.equal(verifyAttestation(att, { nonce: 'b'.repeat(64) }), false);
    assert.equal(att.hardIsolation, true);
    assert.equal(att.networkIsolation, true);
    assert.equal(att.filesystemIsolation, true);
    assert.equal(att.processIsolation, true);
    assert.equal(att.hostProcessDenied, true);
    assert.equal(att.toolAccessMode, 'mediated-only');
    const create = execFile.calls.find(x => x.args[0] === 'create');
    assert.ok(create.args.includes('--network') && create.args.includes('none'));
    assert.ok(create.args.includes('--read-only'));
    assert.ok(create.args.includes('--cap-drop') && create.args.includes('ALL'));
    assert.ok(create.args.includes('--security-opt') && create.args.includes('no-new-privileges'));
    assert.ok(create.args.includes('--pull=never'));
    assert.ok(create.args.includes('--label') && create.args.includes('org.rumbo.guardian.code-mode.managed=true'));
    assert.ok(create.args.includes('org.rumbo.guardian.code-mode.adapter=' + adapter.id));
    const logDriverIndex = create.args.indexOf('--log-driver');
    assert.notEqual(logDriverIndex, -1);
    assert.equal(create.args[logDriverIndex + 1], 'none');
    ok();
  }

  {
    const execFile = fakeExecFile();
    const { adapter } = createDockerSandboxAdapter({ execFile });
    const first = adapter.attest({ nonce: 'b'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    await assert.rejects(adapter.attest({ nonce: 'c'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /sandbox_concurrency_limit/);
    await first;
    ok();
  }

  {
    const execFile = fakeExecFile({ engine: 'Docker Desktop|linux|6.18.33.1-generic' });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'c'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /wsl2_engine_required/);
    ok();
  }

  {
    const previousHost = process.env.DOCKER_HOST;
    const previousContext = process.env.DOCKER_CONTEXT;
    try {
      process.env.DOCKER_HOST = 'unix:///ignored-docker-host.sock';
      process.env.DOCKER_CONTEXT = 'rumbo-context-precedence-test';
      const execFile = fakeExecFile({ contextHost: 'unix:///context-selected.sock' });
      const { adapter } = createDockerSandboxAdapter({ execFile });
      await adapter.attest({ nonce: 'c'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
      const daemonCalls = execFile.calls.filter(call => call.dockerHost !== null);
      assert.ok(daemonCalls.length > 0);
      assert.ok(daemonCalls.every(call => call.dockerHost === 'unix:///context-selected.sock'));
    } finally {
      if (previousHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = previousHost;
      if (previousContext === undefined) delete process.env.DOCKER_CONTEXT;
      else process.env.DOCKER_CONTEXT = previousContext;
    }
    ok();
  }

  {
    const previousHost = process.env.DOCKER_HOST;
    const previousContext = process.env.DOCKER_CONTEXT;
    try {
      process.env.DOCKER_HOST = 'unix:///environment-selected.sock';
      delete process.env.DOCKER_CONTEXT;
      const execFile = fakeExecFile({ contextHost: 'unix:///context-not-selected.sock' });
      const { adapter } = createDockerSandboxAdapter({ execFile });
      await adapter.attest({ nonce: 'd'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
      const daemonCalls = execFile.calls.filter(call => call.dockerHost !== null);
      assert.ok(daemonCalls.length > 0);
      assert.ok(daemonCalls.every(call => call.dockerHost === 'unix:///environment-selected.sock'));
    } finally {
      if (previousHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = previousHost;
      if (previousContext === undefined) delete process.env.DOCKER_CONTEXT;
      else process.env.DOCKER_CONTEXT = previousContext;
    }
    ok();
  }

  {
    for (const contextHost of [
      'npipe:////remote-host/pipe/docker_engine',
      'unix://remote-host/var/run/docker.sock',
      'tcp://127.0.0.1:2376',
      'ssh://user@remote-host'
    ]) {
      const execFile = fakeExecFile({ contextHost });
      const { adapter } = createDockerSandboxAdapter({ execFile });
      await assert.rejects(
        adapter.attest({ nonce: '4'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }),
        /sandbox_docker_endpoint_unsupported/
      );
      assert.equal(execFile.calls.some(call => call.args[0] === 'ps' || call.args[0] === 'create'), false,
        'remote endpoint rejection must precede daemon reconciliation and container creation');
    }
    ok();
  }

  {
    const execFile = fakeExecFile({ contextHost: 'unix:///var/run/docker.sock' });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await adapter.attest({ nonce: '5'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    const pinnedCalls = execFile.calls.filter(call => call.dockerHost !== null);
    assert.ok(pinnedCalls.length > 0);
    assert.ok(pinnedCalls.every(call => call.dockerHost === 'unix:///var/run/docker.sock'));
    ok();
  }

  {
    const execFile = fakeExecFile({ contextHost: 'npipe:////./pipe/dockerDesktopLinuxEngine' });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await adapter.attest({ nonce: 'e'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    execFile.options.contextHost = 'npipe:////./pipe/otherDockerEngine';
    await adapter.attest({ nonce: 'f'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    const pinnedCalls = execFile.calls.filter(call => call.dockerHost !== null);
    assert.ok(pinnedCalls.length > 0, 'all daemon operations must use a pinned Docker endpoint');
    assert.ok(pinnedCalls.every(call => call.dockerHost === 'npipe:////./pipe/dockerDesktopLinuxEngine'));
    assert.equal(execFile.calls.filter(call => call.args[0] === 'context' && call.args[1] === 'show').length, 1);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = fakeSpawn();
    const { adapter } = createDockerSandboxAdapter({ execFile, spawn });
    const firstNonce = '1'.repeat(64);
    const attestation = await adapter.attest({ nonce: firstNonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    const psCount = execFile.calls.filter(call => call.args[0] === 'ps').length;
    execFile.options.daemonId = 'rumbo-engine-b';
    await assert.rejects(
      adapter.attest({ nonce: '2'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }),
      /sandbox_docker_daemon_identity_changed/
    );
    assert.equal(execFile.calls.filter(call => call.args[0] === 'ps').length, psCount,
      'identity mismatch must block reconciliation before enumerating or deleting containers');
    await assert.rejects(adapter.run({
      requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }),
      nonce: firstNonce,
      attestation,
      capabilities: { toolsJson: '[]', describeToolJson: async () => '{}', invokeToolJson: async () => '{}' }
    }), /sandbox_docker_daemon_identity_changed/);
    assert.equal(execFile.calls.filter(call => call.args[0] === 'ps').length, psCount,
      'run must preserve quarantine ownership when the daemon identity changes');
    assert.equal(spawn.calls.length, 0);
    execFile.options.daemonId = 'rumbo-engine-a';
    const recovered = await adapter.attest({ nonce: '3'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    assert.equal(recovered.engine.id, 'rumbo-engine-a');
    ok();
  }

  {
    const execFile = fakeExecFile({ bindMount: true });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'd'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /container_policy_mismatch/);
    ok();
  }

  {
    const execFile = fakeExecFile({ proxyConfig: 'http://proxy.invalid:8080' });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await adapter.attest({ nonce: 'a'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    const createCall = execFile.calls.filter(call => call.args[0] === 'create').at(-1);
    assert.ok(createCall.dockerConfig, 'container creation must use the isolated Docker CLI config');
    const cliConfig = JSON.parse(fs.readFileSync(path.join(createCall.dockerConfig, 'config.json'), 'utf8'));
    assert.deepEqual(cliConfig, { auths: {} });
    assert.equal(Object.prototype.hasOwnProperty.call(cliConfig, 'proxies'), false);
    const containerName = createCall.args[createCall.args.indexOf('--name') + 1];
    assert.deepEqual(execFile.inspectedEnvs.get(containerName), image.Config.Env,
      'the host Docker CLI proxy config must not be injected into the container environment');
    const daemonCalls = execFile.calls.filter(call => !['context'].includes(call.args[0]));
    assert.ok(daemonCalls.length > 0);
    assert.ok(daemonCalls.every(call => call.dockerConfig === createCall.dockerConfig),
      'all Docker daemon operations must use the same isolated CLI config');
    ok();
  }

  {
    const execFile = fakeExecFile({ proxyEnv: true });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'a'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /container_policy_mismatch/);
    ok();
  }

  {
    const execFile = fakeExecFile({ logDriver: 'json-file' });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'b'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /container_policy_mismatch/);
    ok();
  }

  {
    const execFile = fakeExecFile({ policyMismatch: true });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'e'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /container_policy_mismatch/);
    ok();
  }

  {
    const execFile = fakeExecFile({ hostPid: true });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: '9'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /container_policy_mismatch/);
    ok();
  }

  {
    const execFile = fakeExecFile({ probe: { ...probe, seccomp: '0' } });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'f'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /runtime_probe_failed/);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = fakeSpawn();
    const { adapter, verifyAttestation } = createDockerSandboxAdapter({ execFile, spawn });
    const nonce = '1'.repeat(64);
    const att = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    let calls = 0;
    const result = await adapter.run({
      requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }),
      nonce,
      attestation: att,
      capabilities: {
        toolsJson: '[]',
        describeToolJson: async () => '{"decision":"ALLOW"}',
        invokeToolJson: async raw => { calls += 1; return JSON.stringify({ decision: 'ALLOW', raw }); }
      }
    });
    const parsed = JSON.parse(result);
    assert.equal(JSON.parse(parsed.mediatedReply).decision, 'ALLOW');
    assert.equal(calls, 1);
    assert.equal(spawn.calls.length, 1);
    const spawnArgs = spawn.calls[0].args;
    assert.equal(spawnArgs[0], '--config');
    assert.equal(spawnArgs[2], '--host');
    assert.equal(spawnArgs[3], 'npipe:////./pipe/dockerDesktopLinuxEngine');
    assert.equal(spawnArgs[4], 'start');
    assert.equal(spawnArgs[5], '-ai');
    const executionContainer = spawnArgs[6];
    const executionCreate = execFile.calls.filter(call => call.args[0] === 'create').at(-1);
    assert.equal(spawnArgs[1], executionCreate.dockerConfig);
    assert.ok(execFile.calls.some(x => x.args[0] === 'rm' && x.args[1] === '-f' && x.args[2] === executionContainer));
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = fakeSpawn(POLICY.maxToolCalls + 1);
    const { adapter } = createDockerSandboxAdapter({ execFile, spawn });
    const nonce = '3'.repeat(64);
    const att = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    let calls = 0;
    await assert.rejects(adapter.run({
      requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }),
      nonce, attestation: att,
      capabilities: { toolsJson: '[]', describeToolJson: async () => '{}', invokeToolJson: async () => { calls += 1; return '{"decision":"ALLOW"}'; } }
    }), /sandbox_tool_call_budget_exceeded/);
    assert.equal(calls, POLICY.maxToolCalls);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = fakeSpawn(1, 'x'.repeat(POLICY.maxRpcFrameBytes + 1));
    const { adapter } = createDockerSandboxAdapter({ execFile, spawn });
    const nonce = '4'.repeat(64);
    const att = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    let calls = 0;
    await assert.rejects(adapter.run({
      requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }), nonce, attestation: att,
      capabilities: { toolsJson: '[]', describeToolJson: async () => '{}', invokeToolJson: async () => { calls += 1; return '{}'; } }
    }), /sandbox_rpc_frame_limit/);
    assert.equal(calls, 0);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = fakeSpawn(1);
    const { adapter } = createDockerSandboxAdapter({ execFile, spawn });
    const nonce = '5'.repeat(64);
    const att = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    let calls = 0;
    await assert.rejects(adapter.run({
      requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }), nonce, attestation: att,
      capabilities: { toolsJson: '[]', describeToolJson: async () => '{}', invokeToolJson: async () => { calls += 1; return 'x'.repeat(POLICY.maxRpcResponseBytes + 1); } }
    }), /sandbox_rpc_response_limit/);
    assert.equal(calls, 1);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const { adapter, verifyAttestation } = createDockerSandboxAdapter({ execFile });
    const nonce = '2'.repeat(64);
    const att = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    att.probe.uid = 0;
    assert.equal(verifyAttestation(att, { nonce }), false);
    ok();
  }


  {
    const execFile = fakeExecFile();
    const spawn = (file, args, opts) => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.exitCode = null; child.signalCode = null;
      child.kill = () => true;
      let input = ''; let booted = false;
      child.stdin.on('data', chunk => {
        input += chunk.toString('utf8');
        let index;
        while ((index = input.indexOf('\n')) >= 0) {
          const line = input.slice(0, index); input = input.slice(index + 1);
          const msg = JSON.parse(line);
          if (!booted) {
            booted = true;
            const bytes = Buffer.from(JSON.stringify({type:'rpc',id:1,method:'invokeToolJson',arg:'{"text":"café"}'})+'\n','utf8');
            const split = bytes.indexOf(Buffer.from('é')) + 1;
            child.stdout.write(bytes.subarray(0, split));
            child.stdout.write(bytes.subarray(split));
          } else if (msg.type === 'rpc_result') {
            child.stdout.write(Buffer.from(JSON.stringify({type:'result',result:{ok:true}})+'\n','utf8'));
            setImmediate(() => { child.exitCode = 0; child.emit('close',0,null); });
          }
        }
      });
      return child;
    };
    const { adapter } = createDockerSandboxAdapter({ execFile, spawn });
    const nonce = '6'.repeat(64);
    const att = await adapter.attest({ nonce, profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    let received;
    await adapter.run({
      requestJson:JSON.stringify({language:'javascript',code:'return 1;'}),nonce,attestation:att,
      capabilities:{toolsJson:'[]',describeToolJson:async()=> '{}',invokeToolJson:async raw=>{received=raw;return '{"decision":"ALLOW"}';}}
    });
    assert.equal(received,'{"text":"café"}');
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = (file,args,opts) => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.exitCode = null; child.signalCode = null; child.kill = () => true;
      let input = ''; let started = false;
      child.stdin.on('data',chunk => {
        input += chunk.toString('utf8');
        let index;
        while((index=input.indexOf('\n'))>=0){
          const line=input.slice(0,index);input=input.slice(index+1);
          if(!started){
            started=true;
            child.stdout.write(JSON.stringify({type:'rpc',id:1,method:'invokeToolJson',arg:'{}'})+'\n');
            child.stdout.write(JSON.stringify({type:'result',result:{returnedBeforeRead:true}})+'\n');
            setImmediate(()=>{child.exitCode=0;child.emit('close',0,null);});
          }
        }
      });
      return child;
    };
    const { adapter } = createDockerSandboxAdapter({execFile,spawn,timeoutMs:1000});
    const nonce='7'.repeat(64);
    const att=await adapter.attest({nonce,profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE'});
    let settleHostCall;
    const hostCall = new Promise(resolve => { settleHostCall = resolve; });
    await assert.rejects(adapter.run({
      requestJson:JSON.stringify({language:'javascript',code:'return 1;'}),nonce,attestation:att,
      capabilities:{toolsJson:'[]',describeToolJson:async()=> '{}',invokeToolJson:()=>hostCall}
    }),/sandbox_host_calls_pending_at_deadline:1/);
    await assert.rejects(adapter.attest({nonce:'b'.repeat(64),profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE'}),/sandbox_concurrency_limit/);
    settleHostCall('{"decision":"ALLOW"}');
    await new Promise(resolve => setImmediate(resolve));
    const recovered=await adapter.attest({nonce:'c'.repeat(64),profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE'});
    assert.equal(recovered.networkIsolation,true);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = (file,args,opts) => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.exitCode = null; child.signalCode = null; child.kill = () => true;
      let started = false;
      child.stdin.on('data', () => {
        if(started)return;
        started=true;
        setTimeout(()=>child.stdout.write(JSON.stringify({type:'rpc',id:1,method:'invokeToolJson',arg:'{}'})+'\n'),1100);
        setTimeout(()=>{child.exitCode=137;child.signalCode='SIGKILL';child.emit('close',137,'SIGKILL');},1200);
      });
      return child;
    };
    const { adapter } = createDockerSandboxAdapter({execFile,spawn,timeoutMs:1000});
    const nonce='8'.repeat(64);
    const att=await adapter.attest({nonce,profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE'});
    let calls=0;
    await assert.rejects(adapter.run({
      requestJson:JSON.stringify({language:'javascript',code:'return 1;'}),nonce,attestation:att,
      capabilities:{toolsJson:'[]',describeToolJson:async()=> '{}',invokeToolJson:async()=>{calls++;return '{}';}}
    }),/sandbox_execution_timeout/);
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.equal(calls,0);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = fakeSpawn();
    const { adapter } = createDockerSandboxAdapter({execFile,spawn});
    const nonce='9'.repeat(64);
    const att=await adapter.attest({nonce,profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE'});
    const runInput={
      requestJson:JSON.stringify({language:'javascript',code:'return 1;'}),nonce,attestation:att,
      capabilities:{toolsJson:'[]',describeToolJson:async()=> '{}',invokeToolJson:async()=> '{\"decision\":\"ALLOW\"}'}
    };
    execFile.options.rmFailure=true;
    await assert.rejects(adapter.run(runInput),/sandbox_container_cleanup_failed:rumbo-code-/);
    assert.ok(execFile.calls.filter(x=>x.args[0]==='rm').length>=3);
    const createsAfterCleanupFailure = execFile.calls.filter(x=>x.args[0]==='create').length;
    await assert.rejects(adapter.run(runInput),/sandbox_orphan_reconciliation_required:rumbo-code-/);
    assert.equal(execFile.calls.filter(x=>x.args[0]==='create').length,createsAfterCleanupFailure);
    assert.equal(spawn.calls.length,1);
    execFile.options.rmFailure=false;
    const recovered=JSON.parse(await adapter.run(runInput));
    assert.equal(JSON.parse(recovered.mediatedReply).decision,'ALLOW');
    assert.equal(spawn.calls.length,2);
    ok();
  }


  {
    const execFile=fakeExecFile();
    const spawn=(file,args,opts)=>{
      const child=new EventEmitter();
      child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
      child.exitCode=null;child.signalCode=null;child.kill=()=>true;
      let started=false;
      child.stdin.on('data',()=>{
        if(started)return;
        started=true;
        const prefix=Buffer.from('{"type":"rpc","id":1,"method":"invokeToolJson","arg":"','utf8');
        const malformed=Buffer.from([0xc3,0x28]);
        const suffix=Buffer.from('"}\n','utf8');
        child.stdout.write(Buffer.concat([prefix,malformed,suffix]));
        setImmediate(()=>{child.exitCode=0;child.emit('close',0,null);});
      });
      return child;
    };
    const {adapter}=createDockerSandboxAdapter({execFile,spawn});
    const nonce='a'.repeat(64);
    const att=await adapter.attest({nonce,profile:'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE'});
    let calls=0;
    await assert.rejects(adapter.run({
      requestJson:JSON.stringify({language:'javascript',code:'return 1;'}),nonce,attestation:att,
      capabilities:{toolsJson:'[]',describeToolJson:async()=> '{}',invokeToolJson:async()=>{calls++;return '{}';}}
    }),/sandbox_stdout_invalid_utf8/);
    assert.equal(calls,0);
    ok();
  }

  {
    const execFile = fakeExecFile();
    const spawn = (file, args, opts) => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => {
        if (child.exitCode !== null) return true;
        child.exitCode = 137;
        child.signalCode = 'SIGKILL';
        setTimeout(() => child.emit('close', 137, 'SIGKILL'), 5);
        return true;
      };
      child.stdin.on('data', () => {
        setImmediate(() => child.stdin.emit('error', new Error('simulated_stdin_error')));
      });
      return child;
    };
    const { adapter } = createDockerSandboxAdapter({ execFile, spawn });
    const nonce = 'd'.repeat(64);
    const att = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
    await assert.rejects(adapter.run({
      requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }),
      nonce,
      attestation: att,
      capabilities: {
        toolsJson: '[]',
        describeToolJson: async () => '{}',
        invokeToolJson: async () => '{"decision":"ALLOW"}'
      }
    }), /sandbox_stdin_error:simulated_stdin_error/);
    ok();
  }

  {
    for (const [frame, reason] of [
      ['{"type":"result","result":{"value":1,"value":2}}', /sandbox_protocol_duplicate_key/],
      ['{"type":"result","result":1.0}', /sandbox_protocol_non_canonical_number/]
    ]) {
      const spawn = () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => true;
        child.stdin.once('data', () => {
          child.stdout.write(frame + '\n');
          setImmediate(() => child.emit('close', 0, null));
        });
        return child;
      };
      const { adapter } = createDockerSandboxAdapter({ execFile: fakeExecFile(), spawn });
      const nonce = 'f'.repeat(64);
      const attestation = await adapter.attest({ nonce, profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' });
      await assert.rejects(adapter.run({
        requestJson: JSON.stringify({ language: 'javascript', code: 'return 1;' }),
        nonce, attestation,
        capabilities: { toolsJson: '[]', describeToolJson: async () => '{}', invokeToolJson: async () => '{}' }
      }), reason);
    }
    ok();
  }

  assert.equal(passed, 30);
  console.log('RUMBO Docker sandbox adapter: ' + passed + '/30 PASS');
})()
  .catch(error => { console.error(error.stack || error); process.exitCode = 1; })
  .finally(() => {
    for (const [name, value] of inheritedDockerEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });