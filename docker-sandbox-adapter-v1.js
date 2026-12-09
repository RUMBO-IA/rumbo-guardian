'use strict';
const crypto = require('node:crypto');
const { execFile: nodeExecFile, spawn: nodeSpawn } = require('node:child_process');
const { promisify, TextDecoder } = require('node:util');

const DEFAULT_IMAGE = 'node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694';
const PROFILE = 'RUMBO_DOCKER_DESKTOP_WSL2_V1';
const POLICY = Object.freeze({
  network: 'none',
  readonlyRootfs: true,
  capDrop: Object.freeze(['ALL']),
  noNewPrivileges: true,
  seccompRequired: true,
  user: '65532:65532',
  pidNamespace: 'private',
  pidsLimit: 32,
  memoryBytes: 268435456,
  memorySwapBytes: 268435456,
  nanoCpus: 500000000,
  shmBytes: 16777216,
  nofileLimit: 128,
  loggingDriver: 'none',
  tmpfs: '/tmp:rw,noexec,nosuid,nodev,size=16m,uid=65532,gid=65532',
  workdir: '/tmp',
  maxCodeBytes: 65536,
  maxStdoutBytes: 1048576,
  maxStderrBytes: 65536,
  maxRpcFrameBytes: 262144,
  maxRpcResponseBytes: 1048576,
  maxToolManifestBytes: 262144,
  maxRpcCalls: 96,
  maxToolCalls: 32,
  maxSchemaLookups: 64,
  timeoutMs: 20000
});

const PROBE_SOURCE = [
  "const fs=require('node:fs');",
  "const os=require('node:os');",
  "const status=fs.readFileSync('/proc/self/status','utf8').split('\\n');",
  "const field=k=>status.find(x=>x.startsWith(k+':'))?.split(':')[1].trim();",
  "let rootReadonly=false;try{fs.writeFileSync('/etc/rumbo-code-mode-probe','x')}catch(e){rootReadonly=e.code==='EROFS'}",
  "let tmpWritable=false;try{fs.writeFileSync('/tmp/rumbo-probe','x');tmpWritable=true}catch{}",
  "const externalInterfaces=Object.keys(os.networkInterfaces()).filter(x=>x!=='lo');",
  "console.log(JSON.stringify({uid:process.getuid(),gid:process.getgid(),pid:process.pid,seccomp:field('Seccomp'),noNewPrivs:field('NoNewPrivs'),capEff:field('CapEff'),externalInterfaces,rootReadonly,tmpWritable,dockerSocket:fs.existsSync('/var/run/docker.sock'),kernel:os.release(),kernelWsl2:/microsoft-standard-wsl2/i.test(os.release())}))"
].join('');

const RUNNER_SOURCE = [
  "const readline=require('node:readline');",
  "const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});",
  "let booted=false,nextId=0;const pending=new Map();let capabilities;",
  "const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');",
  "const fmt=args=>args.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ');",
  "const safeConsole=Object.freeze({log:(...a)=>process.stderr.write(fmt(a)+'\\n'),info:(...a)=>process.stderr.write(fmt(a)+'\\n'),warn:(...a)=>process.stderr.write(fmt(a)+'\\n'),error:(...a)=>process.stderr.write(fmt(a)+'\\n')});",
  "const rpc=(method,arg)=>new Promise((resolve,reject)=>{const id=++nextId;pending.set(id,{resolve,reject});emit({type:'rpc',id,method,arg});});",
  "async function execute(request){try{const fn=new Function('capabilities','console','require','\"use strict\";return (async()=>{'+request.code+'\\n})()');const result=await fn(capabilities,safeConsole,require);emit({type:'result',result:result===undefined?null:result});}catch(e){emit({type:'error',error:String(e&&e.message||e)});}finally{rl.close();}}",
  "rl.on('line',line=>{let msg;try{msg=JSON.parse(line)}catch(e){emit({type:'error',error:'invalid_host_wire'});rl.close();return;}if(!booted){booted=true;if(!msg||!msg.request||msg.request.language!=='javascript'||typeof msg.request.code!=='string'||typeof msg.toolsJson!=='string'){emit({type:'error',error:'invalid_execution_request'});rl.close();return;}capabilities={toolsJson:msg.toolsJson,describeToolJson:raw=>rpc('describeToolJson',raw),invokeToolJson:raw=>rpc('invokeToolJson',raw)};execute(msg.request);return;}if(msg.type==='rpc_result'&&pending.has(msg.id)){const p=pending.get(msg.id);pending.delete(msg.id);p.resolve(msg.result);}});"
].join('');

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
}
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function makeName(prefix) {
  return prefix + '-' + crypto.randomBytes(12).toString('hex');
}
function parseJson(text, label) {
  try { return JSON.parse(text); } catch (error) { throw new Error(label + '_invalid_json:' + String(error.message || error)); }
}
function createDockerSandboxAdapter(options = {}) {
  const dockerPath = options.dockerPath || (process.platform === 'win32' ? 'docker.exe' : 'docker');
  const imageRef = options.imageRef || DEFAULT_IMAGE;
  const timeoutMs = options.timeoutMs === undefined ? POLICY.timeoutMs : options.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new Error('sandbox_timeout_out_of_range');
  const execFile = options.execFile || nodeExecFile;
  const spawn = options.spawn || nodeSpawn;
  const execFileAsync = promisify(execFile);
  if (typeof imageRef !== 'string' || !/^node@sha256:[a-f0-9]{64}$/.test(imageRef)) {
    throw new Error('sandbox_image_must_be_pinned_by_digest');
  }
  const imageDigest = imageRef.slice('node@sha256:'.length);
  const adapterId = 'rumbo-docker-desktop-wsl2-v1:' + imageDigest;
  const policyDigest = sha256(JSON.stringify(POLICY));
  const signingKey = crypto.randomBytes(32);
  let busy = false;
  let attestationBusy = false;
  const orphanedContainers = new Set();
  const maxOrphanedContainers = 1;

  async function docker(args, timeout = 8000) {
    const result = await execFileAsync(dockerPath, args, {
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8'
    });
    return String((typeof result === 'string' ? result : result.stdout) || '').trim();
  }
  async function removeContainer(name, timeout = 5000) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { await docker(['rm', '-f', name], timeout); return; }
      catch (error) { lastError = error; }
    }
    const error = new Error('sandbox_container_cleanup_failed:' + name);
    if (lastError) error.cause = lastError;
    throw error;
  }
  async function cleanupContainer(name, timeout = 5000) {
    try {
      await removeContainer(name, timeout);
      orphanedContainers.delete(name);
    } catch (error) {
      if (!orphanedContainers.has(name) && orphanedContainers.size >= maxOrphanedContainers) {
        const blocked = new Error('sandbox_orphan_quarantine_limit_exceeded:' + name);
        blocked.cause = error;
        throw blocked;
      }
      orphanedContainers.add(name);
      throw error;
    }
  }
  async function reconcileOrphanedContainers() {
    for (const name of Array.from(orphanedContainers)) {
      try {
        const matches = await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', 'name=^/' + name + '
    const raw = await docker(['image', 'inspect', imageRef]);
    const list = parseJson(raw, 'docker_image_inspect');
    if (!Array.isArray(list) || list.length !== 1) throw new Error('sandbox_image_inspect_shape');
    const image = list[0];
    if (!image.Id || image.Os !== 'linux' || image.Architecture !== 'amd64' ||
        !Array.isArray(image.RepoDigests) || !image.RepoDigests.includes(imageRef)) {
      throw new Error('sandbox_image_digest_or_platform_mismatch');
    }
    return image;
  }
  async function inspectEngine() {
    const raw = await docker(['info', '--format', '{{.OperatingSystem}}|{{.OSType}}|{{.KernelVersion}}']);
    const parts = raw.split('|');
    if (parts.length !== 3 || parts[0] !== 'Docker Desktop' || parts[1] !== 'linux' ||
        !/microsoft-standard-wsl2/i.test(parts[2])) {
      throw new Error('docker_desktop_wsl2_engine_required');
    }
    return { operatingSystem: parts[0], osType: parts[1], kernel: parts[2] };
  }
  function createArgs(name, source, interactive) {
    return [
      'create',
      ...(interactive ? ['--interactive'] : []),
      '--pull=never',
      '--name', name,
      '--label', 'org.rumbo.guardian.code-mode.managed=true',
      '--label', 'org.rumbo.guardian.code-mode.adapter=' + adapterId,
      '--log-driver', POLICY.loggingDriver,
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', String(POLICY.pidsLimit),
      '--memory', String(POLICY.memoryBytes),
      '--memory-swap', String(POLICY.memorySwapBytes),
      '--cpus', '0.50',
      '--shm-size', '16m',
      '--ulimit', 'nofile=128:128',
      '--user', POLICY.user,
      '--workdir', POLICY.workdir,
      '--tmpfs', POLICY.tmpfs,
      '--entrypoint', 'node',
      imageRef,
      '-e', source
    ];
  }
  async function inspectContainer(name, image) {
    const raw = await docker(['inspect', name]);
    const list = parseJson(raw, 'docker_container_inspect');
    if (!Array.isArray(list) || list.length !== 1) throw new Error('sandbox_container_inspect_shape');
    const info = list[0];
    const hc = info.HostConfig || {};
    const cfg = info.Config || {};
    const mounts = Array.isArray(info.Mounts) ? info.Mounts : [];
    const tmpfs = hc.Tmpfs && hc.Tmpfs['/tmp'];
    const tmpfsOptions = typeof tmpfs === 'string' ? tmpfs.split(',') : [];
    const securityOptions = Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt : [];
    const logConfig = hc.LogConfig || {};
    const logOptions = logConfig.Config || {};
    const imageEnv = image.Config && Array.isArray(image.Config.Env) ? image.Config.Env : null;
    const containerEnv = Array.isArray(cfg.Env) ? cfg.Env : null;
    const envMatchesImage = imageEnv !== null && containerEnv !== null &&
      imageEnv.length === containerEnv.length && imageEnv.every((entry, index) => entry === containerEnv[index]);
    const proxyEnvironmentPresent = containerEnv !== null &&
      containerEnv.some(entry => /^(?:http|https|all|no|ftp)_proxy=/i.test(String(entry)));
    const valid = info.Image === image.Id && envMatchesImage && !proxyEnvironmentPresent &&
      logConfig.Type === POLICY.loggingDriver && isRecord(logOptions) && Object.keys(logOptions).length === 0 &&
      hc.NetworkMode === 'none' &&
      hc.ReadonlyRootfs === true &&
      Array.isArray(hc.CapDrop) && hc.CapDrop.includes('ALL') &&
      (!hc.CapAdd || hc.CapAdd.length === 0) &&
      securityOptions.includes('no-new-privileges') && !securityOptions.some(x => String(x).startsWith('seccomp=')) &&
      hc.PidsLimit === POLICY.pidsLimit &&
      hc.Memory === POLICY.memoryBytes &&
      hc.MemorySwap === POLICY.memorySwapBytes &&
      hc.NanoCpus === POLICY.nanoCpus &&
      hc.ShmSize === POLICY.shmBytes &&
      Array.isArray(hc.Ulimits) && hc.Ulimits.some(u => u.Name === 'nofile' && u.Soft === POLICY.nofileLimit && u.Hard === POLICY.nofileLimit) &&
      hc.Runtime === 'runc' &&
      hc.Privileged === false &&
      hc.PidMode === '' &&
      hc.IpcMode === 'private' &&
      hc.CgroupnsMode === 'private' &&
      Object.keys(hc.PortBindings || {}).length === 0 &&
      (!hc.Binds || hc.Binds.length === 0) &&
      (!hc.Mounts || hc.Mounts.length === 0) &&
      (!hc.Devices || hc.Devices.length === 0) &&
      (!hc.DeviceRequests || hc.DeviceRequests.length === 0) &&
      mounts.every(m => m.Type === 'tmpfs') &&
      Object.keys(hc.Tmpfs || {}).length === 1 &&
      ['rw', 'noexec', 'nosuid', 'nodev', 'size=16m', 'uid=65532', 'gid=65532'].every(x => tmpfsOptions.includes(x)) &&
      cfg.User === POLICY.user &&
      cfg.WorkingDir === POLICY.workdir &&
      cfg.Image === imageRef &&
      Array.isArray(cfg.Entrypoint) && cfg.Entrypoint[0] === 'node';
    if (!valid) throw new Error('sandbox_container_policy_mismatch');
    return info;
  }
  function sign(payload) {
    return crypto.createHmac('sha256', signingKey).update(JSON.stringify(payload)).digest('hex');
  }
  function verifyAttestation(attestation, context = {}) {
    if (!isRecord(attestation) || attestation.adapterId !== adapterId ||
        attestation.nonce !== context.nonce || attestation.profile !== PROFILE ||
        attestation.policyDigest !== policyDigest || attestation.imageRef !== imageRef ||
        attestation.hardIsolation !== true || attestation.networkIsolation !== true ||
        attestation.filesystemIsolation !== true || attestation.processIsolation !== true ||
        attestation.hostProcessDenied !== true || attestation.toolAccessMode !== 'mediated-only' ||
        typeof attestation.signature !== 'string' || !/^[a-f0-9]{64}$/.test(attestation.signature)) return false;
    const payload = { ...attestation };
    delete payload.signature;
    const expected = Buffer.from(sign(payload), 'hex');
    const supplied = Buffer.from(attestation.signature, 'hex');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }
  async function attest({ nonce, profile } = {}) {
    if (profile !== 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' ||
        typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) {
      throw new Error('sandbox_attestation_request_invalid');
    }
    if (busy || attestationBusy) throw new Error('sandbox_concurrency_limit');
    attestationBusy = true;
    let name;
    let operationError;
    try {
      await reconcileOrphanedContainers();
      const engine = await inspectEngine();
      const image = await inspectImage();
      name = makeName('rumbo-attest');
      try {
        await docker(createArgs(name, PROBE_SOURCE, false));
        await inspectContainer(name, image);
        const raw = await docker(['start', '-a', name], 10000);
        const probe = parseJson(raw, 'sandbox_probe');
        const externalInterfaces = Array.isArray(probe.externalInterfaces) ? probe.externalInterfaces : ['invalid'];
        const evidence = {
          adapterId,
          nonce,
          profile: PROFILE,
          policyDigest,
          imageRef,
          imageId: image.Id,
          engine,
          probe: {
            uid: probe.uid,
            gid: probe.gid,
            pid: probe.pid,
            seccomp: probe.seccomp,
            noNewPrivs: probe.noNewPrivs,
            capEff: probe.capEff,
            externalInterfaces,
            rootReadonly: probe.rootReadonly,
            tmpWritable: probe.tmpWritable,
            dockerSocket: probe.dockerSocket,
            kernel: probe.kernel,
            kernelWsl2: probe.kernelWsl2
          },
          hardIsolation: engine.operatingSystem === 'Docker Desktop' && probe.kernelWsl2 === true,
          networkIsolation: externalInterfaces.length === 0,
          filesystemIsolation: probe.rootReadonly === true && probe.tmpWritable === true,
          processIsolation: probe.pid === 1,
          hostProcessDenied: probe.dockerSocket === false && probe.pid === 1,
          toolAccessMode: 'mediated-only'
        };
        if (probe.uid !== 65532 || probe.gid !== 65532 || probe.seccomp !== '2' ||
            probe.noNewPrivs !== '1' || probe.capEff !== '0000000000000000' ||
            probe.rootReadonly !== true || probe.tmpWritable !== true ||
            probe.dockerSocket !== false || probe.pid !== 1 || probe.kernelWsl2 !== true ||
            externalInterfaces.length !== 0) {
          throw new Error('sandbox_runtime_probe_failed');
        }
        evidence.signature = sign(evidence);
        if (!verifyAttestation(evidence, { adapterId, nonce })) throw new Error('sandbox_attestation_signature_failed');
        return evidence;
      } catch (error) {
        operationError = error;
        throw error;
      } finally {
        if (name) {
          try { await cleanupContainer(name, 5000); }
          catch (cleanupError) {
            if (operationError) operationError.message += ';' + String(cleanupError.message || cleanupError);
            else throw cleanupError;
          }
        }
      }
    } finally {
      attestationBusy = false;
    }
  }

  async function run({ requestJson, nonce, attestation, capabilities } = {}) {
    if (busy || attestationBusy) throw new Error('sandbox_concurrency_limit');
    if (!verifyAttestation(attestation, { adapterId, nonce }) ||
        !capabilities || typeof capabilities.invokeToolJson !== 'function' ||
        typeof capabilities.describeToolJson !== 'function' || typeof capabilities.toolsJson !== 'string') {
      throw new Error('sandbox_run_gate_failed');
    }
    if (Buffer.byteLength(capabilities.toolsJson, 'utf8') > POLICY.maxToolManifestBytes) throw new Error('sandbox_tool_manifest_too_large');
    const request = parseJson(requestJson, 'sandbox_request');
    if (!isRecord(request) || request.language !== 'javascript' || typeof request.code !== 'string' ||
        Buffer.byteLength(request.code, 'utf8') > POLICY.maxCodeBytes) {
      throw new Error('sandbox_request_invalid');
    }
    busy = true;
    const name = makeName('rumbo-code');
    let child;
    let containerMayExist = false;
    let operationError;
    const pendingForRun = new Set();
    let cleanupFinished = false;
    const releaseBusyIfIdle = () => {
      if (cleanupFinished && pendingForRun.size === 0) busy = false;
    };
    try {
      await reconcileOrphanedContainers();
      const engine = await inspectEngine();
      if (engine.operatingSystem !== attestation.engine.operatingSystem || engine.osType !== attestation.engine.osType || engine.kernel !== attestation.engine.kernel) throw new Error('sandbox_engine_changed_after_attestation');
      const image = await inspectImage();
      if (image.Id !== attestation.imageId) throw new Error('sandbox_image_changed_after_attestation');
      containerMayExist = true;
      await docker(createArgs(name, RUNNER_SOURCE, true));
      await inspectContainer(name, image);
      const resultJson = await new Promise((resolve, reject) => {
        let stdoutBuffer = '';
        const stdoutDecoder = new TextDecoder('utf-8', { fatal: true });
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let resultValue;
        let failure;
        const seenIds = new Set();
        let rpcCount = 0;
        let toolCallCount = 0;
        let schemaLookupCount = 0;
        let finished = false;
        let childClosed = false;
        const pendingHostCalls = new Map();
        let timer;
        const finishFailure = error => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          reject(error);
        };
        const abort = error => {
          if (finished) return;
          failure = error;
          finishFailure(error);
          docker(['kill', name], 3000).catch(() => {});
          if (child) child.kill();
        };
        timer = setTimeout(() => {
          const pendingIds = Array.from(pendingHostCalls.keys()).sort((a, b) => a - b);
          abort(new Error(pendingIds.length
            ? 'sandbox_host_calls_pending_at_deadline:' + pendingIds.join(',')
            : 'sandbox_execution_timeout'));
        }, timeoutMs);
        const send = value => {
          const wire = JSON.stringify(value) + '\n';
          if (Buffer.byteLength(wire, 'utf8') > POLICY.maxRpcResponseBytes + 128) throw new Error('sandbox_rpc_response_limit');
          if (!child || !child.stdin || child.stdin.destroyed) throw new Error('sandbox_stdin_closed');
          child.stdin.write(wire);
        };
        const handleLine = line => {
          if (failure || finished) return;
          if (Buffer.byteLength(line, 'utf8') > POLICY.maxRpcFrameBytes) throw new Error('sandbox_rpc_frame_limit');
          let msg;
          try { msg = JSON.parse(line); } catch { throw new Error('sandbox_protocol_invalid_json'); }
          if (!isRecord(msg)) throw new Error('sandbox_protocol_message_invalid');
          if (resultValue !== undefined) throw new Error('sandbox_message_after_result');
          if (msg.type === 'rpc') {
            rpcCount += 1;
            if (rpcCount > POLICY.maxRpcCalls) throw new Error('sandbox_rpc_budget_exceeded');
            if (!Number.isSafeInteger(msg.id) || msg.id < 1 || seenIds.has(msg.id) ||
                !['invokeToolJson', 'describeToolJson'].includes(msg.method) || typeof msg.arg !== 'string') {
              throw new Error('sandbox_rpc_request_invalid');
            }
            if (Buffer.byteLength(msg.arg, 'utf8') > POLICY.maxRpcFrameBytes) throw new Error('sandbox_rpc_argument_limit');
            seenIds.add(msg.id);
            if (msg.method === 'invokeToolJson' && ++toolCallCount > POLICY.maxToolCalls) throw new Error('sandbox_tool_call_budget_exceeded');
            if (msg.method === 'describeToolJson' && ++schemaLookupCount > POLICY.maxSchemaLookups) throw new Error('sandbox_schema_lookup_budget_exceeded');
            const hostCall = Promise.resolve().then(() => capabilities[msg.method](msg.arg)).then(
              value => {
                const result = String(value);
                if (Buffer.byteLength(result, 'utf8') > POLICY.maxRpcResponseBytes) throw new Error('sandbox_rpc_response_limit');
                if (!childClosed && !finished && !failure) send({ type: 'rpc_result', id: msg.id, result });
              },
              () => {
                if (!childClosed && !finished && !failure) send({ type: 'rpc_result', id: msg.id, result: JSON.stringify({
                  decision: 'DENY', stage: 'sandbox_rpc', reason: 'host_mediated_call_failed',
                  executed: false, invocationAttempted: false, effectOutcome: 'NOT_ATTEMPTED', receipt: null
                }) });
              }
            ).catch(error => {
              if (!failure) failure = error;
              if (!childClosed && !finished) abort(error);
            });
            pendingHostCalls.set(msg.id, hostCall);
            pendingForRun.add(hostCall);
            hostCall.then(
              () => {
                pendingHostCalls.delete(msg.id);
                pendingForRun.delete(hostCall);
                releaseBusyIfIdle();
              },
              () => {
                pendingHostCalls.delete(msg.id);
                pendingForRun.delete(hostCall);
                releaseBusyIfIdle();
              }
            );
            return;
          }
          if (msg.type === 'result' && Object.prototype.hasOwnProperty.call(msg, 'result')) {
            if (resultValue !== undefined) throw new Error('sandbox_duplicate_result');
            resultValue = JSON.stringify(msg.result === undefined ? null : msg.result);
            return;
          }
          if (msg.type === 'error') throw new Error('sandbox_code_error:' + String(msg.error || 'unknown'));
          throw new Error('sandbox_protocol_message_unknown');
        };
        try {
          child = spawn(dockerPath, ['start', '-ai', name], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
          child.stdin.on('error', error => abort(new Error('sandbox_stdin_error:' + String(error && error.message || error))));
          child.stdout.on('data', chunk => {
            if (failure || finished) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > POLICY.maxStdoutBytes) {
              abort(new Error('sandbox_stdout_limit'));
              return;
            }
            try { stdoutBuffer += stdoutDecoder.decode(chunk, { stream: true }); }
            catch { abort(new Error('sandbox_stdout_invalid_utf8')); return; }
            if (stdoutBuffer.length > POLICY.maxStdoutBytes) {
              abort(new Error('sandbox_stdout_limit'));
              return;
            }
            let index;
            while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
              const line = stdoutBuffer.slice(0, index);
              stdoutBuffer = stdoutBuffer.slice(index + 1);
              try { handleLine(line); } catch (error) { abort(error); return; }
            }
          });
          child.stderr.on('data', chunk => {
            stderrBytes += chunk.length;
            if (stderrBytes > POLICY.maxStderrBytes) {
              abort(new Error('sandbox_stderr_limit'));
            }
          });
          child.on('error', finishFailure);
          child.on('close', async (code, signal) => {
            childClosed = true;
            const pending = Array.from(pendingHostCalls.values());
            if (pending.length) await Promise.all(pending);
            if (finished) return;
            try { stdoutBuffer += stdoutDecoder.decode(); }
            catch { return abort(new Error('sandbox_stdout_invalid_utf8')); }
            if (stdoutBuffer.length > 0) return abort(new Error('sandbox_protocol_unterminated_frame'));
            clearTimeout(timer);
            if (failure) {
              finished = true;
              return reject(failure);
            }
            if (code !== 0 || resultValue === undefined) {
              finished = true;
              return reject(new Error('sandbox_process_failed:' + String(code) + ':' + String(signal)));
            }
            finished = true;
            resolve(resultValue);
          });
          send({ request, toolsJson: capabilities.toolsJson });
        } catch (error) {
          finishFailure(error);
        }
      });
      return resultJson;
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      try {
        if (child && child.stdin && !child.stdin.destroyed) {
          try { child.stdin.end(); } catch {}
        }
        try { if (containerMayExist) await cleanupContainer(name, 5000); }
        catch (cleanupError) {
          if (operationError) operationError.message += ';' + String(cleanupError.message || cleanupError);
          else throw cleanupError;
        }
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch {} }
        cleanupFinished = true;
        releaseBusyIfIdle();
      }
    }
  }

  return Object.freeze({
    adapter: Object.freeze({ id: adapterId, attest, run }),
    verifyAttestation,
    imageRef,
    policy: POLICY
  });
}

module.exports = { DEFAULT_IMAGE, PROFILE, POLICY, createDockerSandboxAdapter };]);
        if (matches.split('\n').filter(Boolean).includes(name)) await removeContainer(name, 5000);
        orphanedContainers.delete(name);
      } catch (error) {
        const blocked = new Error('sandbox_orphan_reconciliation_required:' + name);
        blocked.cause = error;
        throw blocked;
      }
    }
  }
  async function inspectImage() {
    const raw = await docker(['image', 'inspect', imageRef]);
    const list = parseJson(raw, 'docker_image_inspect');
    if (!Array.isArray(list) || list.length !== 1) throw new Error('sandbox_image_inspect_shape');
    const image = list[0];
    if (!image.Id || image.Os !== 'linux' || image.Architecture !== 'amd64' ||
        !Array.isArray(image.RepoDigests) || !image.RepoDigests.includes(imageRef)) {
      throw new Error('sandbox_image_digest_or_platform_mismatch');
    }
    return image;
  }
  async function inspectEngine() {
    const raw = await docker(['info', '--format', '{{.OperatingSystem}}|{{.OSType}}|{{.KernelVersion}}']);
    const parts = raw.split('|');
    if (parts.length !== 3 || parts[0] !== 'Docker Desktop' || parts[1] !== 'linux' ||
        !/microsoft-standard-wsl2/i.test(parts[2])) {
      throw new Error('docker_desktop_wsl2_engine_required');
    }
    return { operatingSystem: parts[0], osType: parts[1], kernel: parts[2] };
  }
  function createArgs(name, source, interactive) {
    return [
      'create',
      ...(interactive ? ['--interactive'] : []),
      '--pull=never',
      '--name', name,
      '--log-driver', POLICY.loggingDriver,
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', String(POLICY.pidsLimit),
      '--memory', String(POLICY.memoryBytes),
      '--memory-swap', String(POLICY.memorySwapBytes),
      '--cpus', '0.50',
      '--shm-size', '16m',
      '--ulimit', 'nofile=128:128',
      '--user', POLICY.user,
      '--workdir', POLICY.workdir,
      '--tmpfs', POLICY.tmpfs,
      '--entrypoint', 'node',
      imageRef,
      '-e', source
    ];
  }
  async function inspectContainer(name, image) {
    const raw = await docker(['inspect', name]);
    const list = parseJson(raw, 'docker_container_inspect');
    if (!Array.isArray(list) || list.length !== 1) throw new Error('sandbox_container_inspect_shape');
    const info = list[0];
    const hc = info.HostConfig || {};
    const cfg = info.Config || {};
    const mounts = Array.isArray(info.Mounts) ? info.Mounts : [];
    const tmpfs = hc.Tmpfs && hc.Tmpfs['/tmp'];
    const tmpfsOptions = typeof tmpfs === 'string' ? tmpfs.split(',') : [];
    const securityOptions = Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt : [];
    const logConfig = hc.LogConfig || {};
    const logOptions = logConfig.Config || {};
    const imageEnv = image.Config && Array.isArray(image.Config.Env) ? image.Config.Env : null;
    const containerEnv = Array.isArray(cfg.Env) ? cfg.Env : null;
    const envMatchesImage = imageEnv !== null && containerEnv !== null &&
      imageEnv.length === containerEnv.length && imageEnv.every((entry, index) => entry === containerEnv[index]);
    const proxyEnvironmentPresent = containerEnv !== null &&
      containerEnv.some(entry => /^(?:http|https|all|no|ftp)_proxy=/i.test(String(entry)));
    const valid = info.Image === image.Id && envMatchesImage && !proxyEnvironmentPresent &&
      logConfig.Type === POLICY.loggingDriver && isRecord(logOptions) && Object.keys(logOptions).length === 0 &&
      hc.NetworkMode === 'none' &&
      hc.ReadonlyRootfs === true &&
      Array.isArray(hc.CapDrop) && hc.CapDrop.includes('ALL') &&
      (!hc.CapAdd || hc.CapAdd.length === 0) &&
      securityOptions.includes('no-new-privileges') && !securityOptions.some(x => String(x).startsWith('seccomp=')) &&
      hc.PidsLimit === POLICY.pidsLimit &&
      hc.Memory === POLICY.memoryBytes &&
      hc.MemorySwap === POLICY.memorySwapBytes &&
      hc.NanoCpus === POLICY.nanoCpus &&
      hc.ShmSize === POLICY.shmBytes &&
      Array.isArray(hc.Ulimits) && hc.Ulimits.some(u => u.Name === 'nofile' && u.Soft === POLICY.nofileLimit && u.Hard === POLICY.nofileLimit) &&
      hc.Runtime === 'runc' &&
      hc.Privileged === false &&
      hc.PidMode === '' &&
      hc.IpcMode === 'private' &&
      hc.CgroupnsMode === 'private' &&
      Object.keys(hc.PortBindings || {}).length === 0 &&
      (!hc.Binds || hc.Binds.length === 0) &&
      (!hc.Mounts || hc.Mounts.length === 0) &&
      (!hc.Devices || hc.Devices.length === 0) &&
      (!hc.DeviceRequests || hc.DeviceRequests.length === 0) &&
      mounts.every(m => m.Type === 'tmpfs') &&
      Object.keys(hc.Tmpfs || {}).length === 1 &&
      ['rw', 'noexec', 'nosuid', 'nodev', 'size=16m', 'uid=65532', 'gid=65532'].every(x => tmpfsOptions.includes(x)) &&
      cfg.User === POLICY.user &&
      cfg.WorkingDir === POLICY.workdir &&
      cfg.Image === imageRef &&
      Array.isArray(cfg.Entrypoint) && cfg.Entrypoint[0] === 'node';
    if (!valid) throw new Error('sandbox_container_policy_mismatch');
    return info;
  }
  function sign(payload) {
    return crypto.createHmac('sha256', signingKey).update(JSON.stringify(payload)).digest('hex');
  }
  function verifyAttestation(attestation, context = {}) {
    if (!isRecord(attestation) || attestation.adapterId !== adapterId ||
        attestation.nonce !== context.nonce || attestation.profile !== PROFILE ||
        attestation.policyDigest !== policyDigest || attestation.imageRef !== imageRef ||
        attestation.hardIsolation !== true || attestation.networkIsolation !== true ||
        attestation.filesystemIsolation !== true || attestation.processIsolation !== true ||
        attestation.hostProcessDenied !== true || attestation.toolAccessMode !== 'mediated-only' ||
        typeof attestation.signature !== 'string' || !/^[a-f0-9]{64}$/.test(attestation.signature)) return false;
    const payload = { ...attestation };
    delete payload.signature;
    const expected = Buffer.from(sign(payload), 'hex');
    const supplied = Buffer.from(attestation.signature, 'hex');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }
  async function attest({ nonce, profile } = {}) {
    if (profile !== 'RUMBO_AGENT_CAPABILITY_RUNTIME_V7_STRICT_WIRE' ||
        typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) {
      throw new Error('sandbox_attestation_request_invalid');
    }
    if (busy || attestationBusy) throw new Error('sandbox_concurrency_limit');
    attestationBusy = true;
    let name;
    let operationError;
    try {
      const engine = await inspectEngine();
      const image = await inspectImage();
      name = makeName('rumbo-attest');
      try {
        await docker(createArgs(name, PROBE_SOURCE, false));
        await inspectContainer(name, image);
        const raw = await docker(['start', '-a', name], 10000);
        const probe = parseJson(raw, 'sandbox_probe');
        const externalInterfaces = Array.isArray(probe.externalInterfaces) ? probe.externalInterfaces : ['invalid'];
        const evidence = {
          adapterId,
          nonce,
          profile: PROFILE,
          policyDigest,
          imageRef,
          imageId: image.Id,
          engine,
          probe: {
            uid: probe.uid,
            gid: probe.gid,
            pid: probe.pid,
            seccomp: probe.seccomp,
            noNewPrivs: probe.noNewPrivs,
            capEff: probe.capEff,
            externalInterfaces,
            rootReadonly: probe.rootReadonly,
            tmpWritable: probe.tmpWritable,
            dockerSocket: probe.dockerSocket,
            kernel: probe.kernel,
            kernelWsl2: probe.kernelWsl2
          },
          hardIsolation: engine.operatingSystem === 'Docker Desktop' && probe.kernelWsl2 === true,
          networkIsolation: externalInterfaces.length === 0,
          filesystemIsolation: probe.rootReadonly === true && probe.tmpWritable === true,
          processIsolation: probe.pid === 1,
          hostProcessDenied: probe.dockerSocket === false && probe.pid === 1,
          toolAccessMode: 'mediated-only'
        };
        if (probe.uid !== 65532 || probe.gid !== 65532 || probe.seccomp !== '2' ||
            probe.noNewPrivs !== '1' || probe.capEff !== '0000000000000000' ||
            probe.rootReadonly !== true || probe.tmpWritable !== true ||
            probe.dockerSocket !== false || probe.pid !== 1 || probe.kernelWsl2 !== true ||
            externalInterfaces.length !== 0) {
          throw new Error('sandbox_runtime_probe_failed');
        }
        evidence.signature = sign(evidence);
        if (!verifyAttestation(evidence, { adapterId, nonce })) throw new Error('sandbox_attestation_signature_failed');
        return evidence;
      } catch (error) {
        operationError = error;
        throw error;
      } finally {
        if (name) {
          try { await removeContainer(name, 5000); }
          catch (cleanupError) {
            if (operationError) operationError.message += ';' + String(cleanupError.message || cleanupError);
            else throw cleanupError;
          }
        }
      }
    } finally {
      attestationBusy = false;
    }
  }

  async function run({ requestJson, nonce, attestation, capabilities } = {}) {
    if (busy || attestationBusy) throw new Error('sandbox_concurrency_limit');
    if (!verifyAttestation(attestation, { adapterId, nonce }) ||
        !capabilities || typeof capabilities.invokeToolJson !== 'function' ||
        typeof capabilities.describeToolJson !== 'function' || typeof capabilities.toolsJson !== 'string') {
      throw new Error('sandbox_run_gate_failed');
    }
    if (Buffer.byteLength(capabilities.toolsJson, 'utf8') > POLICY.maxToolManifestBytes) throw new Error('sandbox_tool_manifest_too_large');
    const request = parseJson(requestJson, 'sandbox_request');
    if (!isRecord(request) || request.language !== 'javascript' || typeof request.code !== 'string' ||
        Buffer.byteLength(request.code, 'utf8') > POLICY.maxCodeBytes) {
      throw new Error('sandbox_request_invalid');
    }
    busy = true;
    const name = makeName('rumbo-code');
    let child;
    let operationError;
    const pendingForRun = new Set();
    let cleanupFinished = false;
    const releaseBusyIfIdle = () => {
      if (cleanupFinished && pendingForRun.size === 0) busy = false;
    };
    try {
      const engine = await inspectEngine();
      if (engine.operatingSystem !== attestation.engine.operatingSystem || engine.osType !== attestation.engine.osType || engine.kernel !== attestation.engine.kernel) throw new Error('sandbox_engine_changed_after_attestation');
      const image = await inspectImage();
      if (image.Id !== attestation.imageId) throw new Error('sandbox_image_changed_after_attestation');
      await docker(createArgs(name, RUNNER_SOURCE, true));
      await inspectContainer(name, image);
      const resultJson = await new Promise((resolve, reject) => {
        let stdoutBuffer = '';
        const stdoutDecoder = new TextDecoder('utf-8', { fatal: true });
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let resultValue;
        let failure;
        const seenIds = new Set();
        let rpcCount = 0;
        let toolCallCount = 0;
        let schemaLookupCount = 0;
        let finished = false;
        let childClosed = false;
        const pendingHostCalls = new Map();
        let timer;
        const finishFailure = error => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          reject(error);
        };
        const abort = error => {
          if (finished) return;
          failure = error;
          finishFailure(error);
          docker(['kill', name], 3000).catch(() => {});
          if (child) child.kill();
        };
        timer = setTimeout(() => {
          const pendingIds = Array.from(pendingHostCalls.keys()).sort((a, b) => a - b);
          abort(new Error(pendingIds.length
            ? 'sandbox_host_calls_pending_at_deadline:' + pendingIds.join(',')
            : 'sandbox_execution_timeout'));
        }, timeoutMs);
        const send = value => {
          const wire = JSON.stringify(value) + '\n';
          if (Buffer.byteLength(wire, 'utf8') > POLICY.maxRpcResponseBytes + 128) throw new Error('sandbox_rpc_response_limit');
          if (!child || !child.stdin || child.stdin.destroyed) throw new Error('sandbox_stdin_closed');
          child.stdin.write(wire);
        };
        const handleLine = line => {
          if (failure || finished) return;
          if (Buffer.byteLength(line, 'utf8') > POLICY.maxRpcFrameBytes) throw new Error('sandbox_rpc_frame_limit');
          let msg;
          try { msg = JSON.parse(line); } catch { throw new Error('sandbox_protocol_invalid_json'); }
          if (!isRecord(msg)) throw new Error('sandbox_protocol_message_invalid');
          if (resultValue !== undefined) throw new Error('sandbox_message_after_result');
          if (msg.type === 'rpc') {
            rpcCount += 1;
            if (rpcCount > POLICY.maxRpcCalls) throw new Error('sandbox_rpc_budget_exceeded');
            if (!Number.isSafeInteger(msg.id) || msg.id < 1 || seenIds.has(msg.id) ||
                !['invokeToolJson', 'describeToolJson'].includes(msg.method) || typeof msg.arg !== 'string') {
              throw new Error('sandbox_rpc_request_invalid');
            }
            if (Buffer.byteLength(msg.arg, 'utf8') > POLICY.maxRpcFrameBytes) throw new Error('sandbox_rpc_argument_limit');
            seenIds.add(msg.id);
            if (msg.method === 'invokeToolJson' && ++toolCallCount > POLICY.maxToolCalls) throw new Error('sandbox_tool_call_budget_exceeded');
            if (msg.method === 'describeToolJson' && ++schemaLookupCount > POLICY.maxSchemaLookups) throw new Error('sandbox_schema_lookup_budget_exceeded');
            const hostCall = Promise.resolve().then(() => capabilities[msg.method](msg.arg)).then(
              value => {
                const result = String(value);
                if (Buffer.byteLength(result, 'utf8') > POLICY.maxRpcResponseBytes) throw new Error('sandbox_rpc_response_limit');
                if (!childClosed && !finished && !failure) send({ type: 'rpc_result', id: msg.id, result });
              },
              () => {
                if (!childClosed && !finished && !failure) send({ type: 'rpc_result', id: msg.id, result: JSON.stringify({
                  decision: 'DENY', stage: 'sandbox_rpc', reason: 'host_mediated_call_failed',
                  executed: false, invocationAttempted: false, effectOutcome: 'NOT_ATTEMPTED', receipt: null
                }) });
              }
            ).catch(error => {
              if (!failure) failure = error;
              if (!childClosed && !finished) abort(error);
            });
            pendingHostCalls.set(msg.id, hostCall);
            pendingForRun.add(hostCall);
            hostCall.then(
              () => {
                pendingHostCalls.delete(msg.id);
                pendingForRun.delete(hostCall);
                releaseBusyIfIdle();
              },
              () => {
                pendingHostCalls.delete(msg.id);
                pendingForRun.delete(hostCall);
                releaseBusyIfIdle();
              }
            );
            return;
          }
          if (msg.type === 'result' && Object.prototype.hasOwnProperty.call(msg, 'result')) {
            if (resultValue !== undefined) throw new Error('sandbox_duplicate_result');
            resultValue = JSON.stringify(msg.result === undefined ? null : msg.result);
            return;
          }
          if (msg.type === 'error') throw new Error('sandbox_code_error:' + String(msg.error || 'unknown'));
          throw new Error('sandbox_protocol_message_unknown');
        };
        try {
          child = spawn(dockerPath, ['start', '-ai', name], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
          child.stdin.on('error', error => abort(new Error('sandbox_stdin_error:' + String(error && error.message || error))));
          child.stdout.on('data', chunk => {
            if (failure || finished) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > POLICY.maxStdoutBytes) {
              abort(new Error('sandbox_stdout_limit'));
              return;
            }
            try { stdoutBuffer += stdoutDecoder.decode(chunk, { stream: true }); }
            catch { abort(new Error('sandbox_stdout_invalid_utf8')); return; }
            if (stdoutBuffer.length > POLICY.maxStdoutBytes) {
              abort(new Error('sandbox_stdout_limit'));
              return;
            }
            let index;
            while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
              const line = stdoutBuffer.slice(0, index);
              stdoutBuffer = stdoutBuffer.slice(index + 1);
              try { handleLine(line); } catch (error) { abort(error); return; }
            }
          });
          child.stderr.on('data', chunk => {
            stderrBytes += chunk.length;
            if (stderrBytes > POLICY.maxStderrBytes) {
              abort(new Error('sandbox_stderr_limit'));
            }
          });
          child.on('error', finishFailure);
          child.on('close', async (code, signal) => {
            childClosed = true;
            const pending = Array.from(pendingHostCalls.values());
            if (pending.length) await Promise.all(pending);
            if (finished) return;
            try { stdoutBuffer += stdoutDecoder.decode(); }
            catch { return abort(new Error('sandbox_stdout_invalid_utf8')); }
            if (stdoutBuffer.length > 0) return abort(new Error('sandbox_protocol_unterminated_frame'));
            clearTimeout(timer);
            if (failure) {
              finished = true;
              return reject(failure);
            }
            if (code !== 0 || resultValue === undefined) {
              finished = true;
              return reject(new Error('sandbox_process_failed:' + String(code) + ':' + String(signal)));
            }
            finished = true;
            resolve(resultValue);
          });
          send({ request, toolsJson: capabilities.toolsJson });
        } catch (error) {
          finishFailure(error);
        }
      });
      return resultJson;
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      try {
        if (child && child.stdin && !child.stdin.destroyed) {
          try { child.stdin.end(); } catch {}
        }
        try { await removeContainer(name, 5000); }
        catch (cleanupError) {
          if (operationError) operationError.message += ';' + String(cleanupError.message || cleanupError);
          else throw cleanupError;
        }
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch {} }
        cleanupFinished = true;
        releaseBusyIfIdle();
      }
    }
  }

  return Object.freeze({
    adapter: Object.freeze({ id: adapterId, attest, run }),
    verifyAttestation,
    imageRef,
    policy: POLICY
  });
}

module.exports = { DEFAULT_IMAGE, PROFILE, POLICY, createDockerSandboxAdapter };