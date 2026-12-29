import { Archil, ArchilError, type Sandbox as ArchilSandbox } from 'archil';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// 20 minutes: room for the task; the Free plan caps a session at 30 minutes. onTimeout 'delete' then removes
// a leaked sandbox instead of pausing it (https://docs.archil.com/compute/sandboxes/introduction, "Setting a time to live").
const LIFETIME_S = 20 * 60;
const TAG = { bench: 'agent-sandbox-bench' };
const REGION = 'aws-us-east-1';
const CONTROL_URL = 'https://control.green.us-east-1.aws.prod.archil.com';

// Every setting the SDK would otherwise read from ARCHIL_API_KEY, ARCHIL_REGION, ARCHIL_S3_BASE_URL or
// ARCHIL_MAX_THROTTLE_WAIT. maxThrottleWait 0: a region without capacity fails at once instead of the SDK
// waiting up to 10 s inside create().
function client(): Archil {
  return new Archil({
    apiKey: need('BENCH_ARCHIL_API_KEY'),
    region: REGION,
    baseUrl: CONTROL_URL,
    s3BaseUrl: CONTROL_URL.replace('//control.', '//s3.'),
    maxThrottleWait: 0,
  });
}

function isNotFound(e: unknown): boolean {
  return e instanceof ArchilError && e.status === 404;
}

class ArchilBox implements Sandbox {
  readonly id: string;
  constructor(readonly inner: ArchilSandbox) {
    this.id = inner.id;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    // The SDK returns the exit code instead of throwing; the sandbox has no command time limit of its own.
    const r = await this.inner.exec(command, { timeoutSeconds: Math.ceil((opts?.timeoutMs ?? LIFETIME_S * 1000) / 1000) });
    if (r.status === 'timed_out' || r.status === 'cancelled') {
      throw new Error(`command ${r.status}${r.exitReason ? `: ${r.exitReason}` : ''}`);
    }
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? -1 };
  }

  async destroy() {
    try {
      await this.inner.delete();
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
}

const provider: Provider = {
  slug: 'archil',
  name: 'Archil',
  sdkPackage: 'archil',
  env: ['BENCH_ARCHIL_API_KEY'],
  config: 'Default image chosen by Archil, 1 vCPU / 2 GiB (the default and the Free plan size), region aws-us-east-1 (N. Virginia).',
  // The docs disagree on the server's default image (ghcr.io/archil-data/sandbox, node:24-bookworm, or the
  // SDK's ubuntu:26.04). This installs git and Node.js only when the image lacks them, and is a no-op otherwise.
  taskSetup:
    'if command -v git >/dev/null && command -v node >/dev/null && command -v npm >/dev/null; then echo present; ' +
    'else S=$([ "$(id -u)" = 0 ] || echo sudo); $S apt-get update -qq && DEBIAN_FRONTEND=noninteractive $S apt-get install -y -qq git nodejs npm >/dev/null; fi',

  async create() {
    // wait defaults to true: resolves once the sandbox is running.
    const inner = await client().sandboxes.create({
      name: benchName(),
      labels: TAG,
      maxTtlSeconds: LIFETIME_S,
      idleTtlSeconds: LIFETIME_S,
      onTimeout: 'delete',
    });
    return new ArchilBox(inner);
  },

  pause: {
    kind: 'explicit',
    // The docs promise pause snapshots memory with the disk, so running processes are intact after resume.
    // pause() waits until the sandbox reports paused and throws SandboxPauseError if the snapshot fails.
    async pause(sb) {
      await (sb as ArchilBox).inner.pause();
    },
    // resume() restores the memory snapshot and waits until the sandbox is running again.
    async resume(sb) {
      return new ArchilBox(await (sb as ArchilBox).inner.resume());
    },
  },

  async cleanup() {
    const sandboxes = await client().sandboxes.list({ labels: TAG });
    let n = 0;
    for (const s of sandboxes) {
      try {
        await s.delete();
        n++;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    return n;
  },
};

export default provider;
