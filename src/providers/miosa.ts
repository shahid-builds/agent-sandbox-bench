import { Miosa, NotFoundError, type Sandbox as MiosaSandbox } from '@miosa/sdk';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// 20 minutes. MIOSA's timeout counts from the last activity; when it runs out a persistent sandbox is stopped
// (no compute charge), and cleanup() deletes it (https://miosa.ai/docs/develop/sandboxes/timeouts.md).
const LIFETIME_S = 20 * 60;
const TAG = 'agent-sandbox-bench';
// Seconds the create request may hold until the sandbox is command-ready (the API accepts 2 to 120).
const CREATE_WAIT_S = 120;

// Every setting the SDK would otherwise read from MIOSA_API_KEY, MIOSA_BASE_URL, MIOSA_TENANT, MIOSA_REGION or
// MIOSA_RUNNER_MODE: an empty tenant and region are sent as none. maxRetries 0: the SDK retries nothing.
// timeout: per request; exec sets its own deadline from the command's timeout.
function client(): Miosa {
  return new Miosa({
    apiKey: need('BENCH_MIOSA_API_KEY'),
    baseUrl: 'https://api.miosa.ai/api/v1',
    tenant: '',
    region: '',
    maxRetries: 0,
    timeout: 180_000,
    runner: { enabled: false },
  });
}

class MiosaBox implements Sandbox {
  readonly id: string;
  constructor(readonly inner: MiosaSandbox) {
    this.id = inner.id;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    // A non-zero exit comes back in exitCode; the API's own default timeout is 30 to 60 s, so always pass one.
    const r = await this.inner.exec(command, { timeoutSec: Math.ceil((opts?.timeoutMs ?? LIFETIME_S * 1000) / 1000) });
    if (r.timedOut) throw new Error(`command timed out after ${Math.ceil((opts?.timeoutMs ?? LIFETIME_S * 1000) / 1000)} s`);
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  }

  async destroy() {
    try {
      await this.inner.destroy();
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
      return;
    }
    // The free plan caps memory running at once (8 GiB), and a deleted sandbox counts until it is gone,
    // so wait for that before the next create. The runner does not time this wait.
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      try {
        await this.inner.refresh();
      } catch (e) {
        if (e instanceof NotFoundError) return;
        throw e;
      }
      if (this.inner.state === 'destroyed') return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

const provider: Provider = {
  slug: 'miosa',
  name: 'MIOSA',
  sdkPackage: '@miosa/sdk',
  env: ['BENCH_MIOSA_API_KEY'],
  config:
    "Default image (template miosa-sandbox), default size small (2 vCPU / 4 GiB), Firecracker runtime, region chosen by MIOSA (all its regions are in the US).",
  // The docs list Node.js in the image but do not say git or the Node.js version. This installs them only when
  // missing and is a no-op otherwise.
  taskSetup:
    'if command -v git >/dev/null && command -v node >/dev/null && command -v npm >/dev/null; then echo present; ' +
    'else S=$([ "$(id -u)" = 0 ] || echo sudo); $S apt-get update -qq && DEBIAN_FRONTEND=noninteractive $S apt-get install -y -qq git nodejs npm >/dev/null; fi',

  async create() {
    // A name or tags send the create through the control plane (POST /sandboxes), not the SOMA runner, which has
    // no pause. runtime 'firecracker' is the documented default when omitted; it is set so pause keeps working.
    const inner = await client().sandboxes.create({
      name: benchName(),
      tags: [TAG],
      runtime: 'firecracker',
      timeoutSec: LIFETIME_S,
      idleTimeoutSec: LIFETIME_S,
      wait: CREATE_WAIT_S,
    });
    // The SDK refuses exec unless the sandbox it holds is running.
    if (inner.state !== 'running') {
      const box = new MiosaBox(inner);
      await box.destroy().catch(() => {});
      throw new Error(`sandbox ${inner.id} not ready after ${CREATE_WAIT_S} s (state ${inner.state})`);
    }
    return new MiosaBox(inner);
  },

  pause: {
    kind: 'explicit',
    // The docs promise a paused Firecracker sandbox is suspended in place with memory and processes intact for
    // up to 30 minutes, after which it behaves like a stop (https://miosa.ai/docs/develop/sandboxes/lifecycle.md).
    async pause(sb) {
      const inner = (sb as MiosaBox).inner;
      await inner.pause();
      // The pause call may answer while the sandbox is still pausing; poll the sandbox record until it settles.
      const deadline = Date.now() + 120_000;
      while (inner.state === 'pausing' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        await inner.refresh();
      }
      if (inner.state !== 'paused') throw new Error(`pause ended in state ${inner.state}`);
      // A resume while the post-pause checkpoint is still running answers 503 RESTORE_TRANSIENT; the SDK's
      // waitForCheckpoint() waits for it, so this time is counted as part of the pause.
      if (!(await inner.waitForCheckpoint({ timeout: 120 }))) throw new Error('pause checkpoint still pending after 120 s');
    },
    async resume(sb) {
      const inner = (sb as MiosaBox).inner;
      await inner.resume();
      // The SDK refuses exec until it has seen the sandbox running again.
      if (inner.state !== 'running' && !(await inner.waitUntilReady({ timeout: 120 }))) {
        throw new Error(`sandbox not running 120 s after resume (state ${inner.state})`);
      }
      return new MiosaBox(inner);
    },
  },

  async cleanup() {
    // One page of up to 100 is plenty: the Free plan runs at most 5 sandboxes at once.
    const leftovers = await client().sandboxes.list({ tags: [TAG], includeErrored: true, limit: 100 });
    let n = 0;
    for (const s of leftovers) {
      if (s.state === 'destroyed' || s.state === 'destroying') continue;
      try {
        await s.destroy();
        n++;
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
    }
    return n;
  },
};

export default provider;
