import { ModalClient, NotFoundError, type App, type Sandbox as ModalSandbox, type SandboxSnapshot } from 'modal';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

const APP_NAME = 'agent-sandbox-bench';
const TAG = { bench: 'agent-sandbox-bench' };

// One client and App lookup per process, made on first use. Passing tokenId and tokenSecret replaces
// any MODAL_TOKEN_* variables or ~/.modal.toml profile credentials (ModalClient constructor).
let session: { client: ModalClient; app: Promise<App> } | undefined;
function modal() {
  if (!session) {
    const client = new ModalClient({ tokenId: need('BENCH_MODAL_TOKEN_ID'), tokenSecret: need('BENCH_MODAL_TOKEN_SECRET') });
    session = { client, app: client.apps.fromName(APP_NAME, { createIfMissing: true }) };
  }
  return session;
}

async function terminate(sb: ModalSandbox): Promise<void> {
  try {
    await sb.terminate();
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
}

interface Handle extends Sandbox {
  raw: ModalSandbox;
  snapshot?: SandboxSnapshot;
}

function wrap(raw: ModalSandbox): Handle {
  return {
    id: raw.sandboxId,
    raw,
    async exec(command, opts) {
      // Modal wants exec timeouts in whole seconds.
      const timeoutMs = opts?.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) * 1000 : undefined;
      const p = await raw.exec(['sh', '-c', command], { stdout: 'pipe', stderr: 'pipe', timeoutMs });
      const [stdout, stderr, exitCode] = await Promise.all([p.stdout.readText(), p.stderr.readText(), p.wait()]);
      return { stdout, stderr, exitCode };
    },
    destroy: () => terminate(raw),
  };
}

const provider: Provider = {
  slug: 'modal',
  name: 'Modal Sandboxes',
  sdkPackage: 'modal',
  env: ['BENCH_MODAL_TOKEN_ID', 'BENCH_MODAL_TOKEN_SECRET'],
  config:
    'Public node:22 image from Docker Hub on the VM runtime with memory snapshots enabled, 1 physical core (2 vCPU) and 4 GiB requested, no region pinned.',

  async create() {
    const { client, app } = modal();
    // Modal has no default image with Node, so we use the public node:22 image (Debian with git, node, npm).
    // Modal imports it on first use and caches it after that.
    const image = client.images.fromRegistry('node:22');
    const raw = await client.sandboxes.create(await app, image, {
      name: benchName(),
      tags: TAG,
      // Modal counts CPU in physical cores; one core is 2 vCPU.
      cpu: 1,
      memoryMiB: 4096,
      // A 15-minute task plus some margin; a leaked sandbox stops on its own after this.
      timeoutMs: 20 * 60 * 1000,
      // Memory snapshots are the only Modal mode that keeps running processes. Modal recommends the VM
      // runtime for them: on gVisor, a restore kills processes started with exec. Sandboxes with memory
      // snapshots enabled cannot pin a region, and pinning one costs 1.15x-1.75x anyway.
      runtime: 'vm',
      experimentalEnableSnapshot: true,
    });
    return wrap(raw);
  },

  // Modal's experimentalPause() exists only for persistent Sandboxes, and those keep the filesystem but
  // not memory or processes. A memory snapshot keeps both, but it restores into a new Sandbox with a new
  // ID: pause = experimentalSnapshot() (which currently also stops the Sandbox) then terminate, and
  // resume = experimentalFromSnapshot(). Memory snapshots are alpha and expire after 7 days.
  pause: {
    kind: 'explicit',
    async pause(sb) {
      const h = sb as Handle;
      h.snapshot = await h.raw.experimentalSnapshot();
      await terminate(h.raw);
    },
    async resume(sb) {
      const h = sb as Handle;
      if (!h.snapshot) throw new Error('resume called before pause');
      return wrap(await modal().client.sandboxes.experimentalFromSnapshot(h.snapshot));
    },
  },

  async cleanup() {
    const { client, app } = modal();
    let n = 0;
    for await (const sb of client.sandboxes.list({ appId: (await app).appId, tags: TAG })) {
      await terminate(sb);
      n++;
    }
    // The runner calls cleanup last, and an open client can keep Node running; the next create() opens a new one.
    client.close();
    session = undefined;
    return n;
  },
};

export default provider;
