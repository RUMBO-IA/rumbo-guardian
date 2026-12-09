'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { DEFAULT_IMAGE, POLICY, createDockerSandboxAdapter } = require('../docker-sandbox-adapter-v1.js');

const image = { Id: 'sha256:rumbo-image-config', RepoDigests: [DEFAULT_IMAGE], Os: 'linux', Architecture: 'amd64' };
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
      SecurityOpt: ['no-new-privileges'], PidsLimit: POLICY.pidsLimit,
      Memory: POLICY.memoryBytes, MemorySwap: POLICY.memorySwapBytes,
      NanoCpus: POLICY.nanoCpus, ShmSize: POLICY.shmBytes,
      Ulimits: [{ Name: 'nofile', Soft: POLICY.nofileLimit, Hard: POLICY.nofileLimit }],
      Runtime: 'runc', Privileged: false, PidMode: '', IpcMode: 'private', CgroupnsMode: 'private', PortBindings: {},
      Binds: null, Mounts: null, Devices: [], DeviceRequests: [],
      Tmpfs: { '/tmp': POLICY.tmpfs.split(':').slice(1).join(':') }
    },
    Config: { User: POLICY.user, WorkingDir: '/tmp', Image: DEFAULT_IMAGE, Entrypoint: ['node'] },
    Mounts: [],
    ...overrides
  };
}
function fakeExecFile(options = {}) {
  const calls = [];
  const execFile = (file, args, opts, callback) => {
    calls.push({ file, args: [...args] });
    let stdout = '';
    let error = null;
    if (args[0] === 'image' && args[1] === 'inspect') stdout = JSON.stringify([image]);
    else if (args[0] === 'info') stdout = options.engine || 'Docker Desktop|linux|6.18.33.1-microsoft-standard-WSL2';
    else if (args[0] === 'create') stdout = 'fake-container-id';
    else if (args[0] === 'inspect') {
      let info = containerInfo();
      if (options.bindMount) info.Mounts = [{ Type: 'bind', Source: 'C:/Users', Destination: '/host' }];
      if (options.policyMismatch) info.HostConfig.NetworkMode = 'bridge';
      if (options.hostPid) info.HostConfig.PidMode = 'host';
      stdout = JSON.stringify([info]);
    } else if (args[0] === 'start') stdout = JSON.stringify(options.probe || probe);
    else if (args[0] === 'rm' || args[0] === 'kill') stdout = args[1] || '';
    else error = new Error('unexpected_docker_command:' + args.join(' '));
    setImmediate(() => callback(error, stdout, ''));
  };
  execFile.calls = calls;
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
    ok();
  }

  {
    const execFile = fakeExecFile({ engine: 'Docker Desktop|linux|6.18.33.1-generic' });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'c'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /wsl2_engine_required/);
    ok();
  }

  {
    const execFile = fakeExecFile({ bindMount: true });
    const { adapter } = createDockerSandboxAdapter({ execFile });
    await assert.rejects(adapter.attest({ nonce: 'd'.repeat(64), profile: 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' }), /container_policy_mismatch/);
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
    assert.deepEqual(spawn.calls[0].args.slice(0, 2), ['start', '-ai']);
    assert.ok(execFile.calls.some(x => x.args[0] === 'rm'));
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

  assert.equal(passed, 12);
  console.log('RUMBO Docker sandbox adapter: ' + passed + '/12 PASS');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });