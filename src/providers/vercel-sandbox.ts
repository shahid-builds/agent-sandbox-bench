import { APIError, Sandbox as VercelSandbox } from '@vercel/sandbox';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

const TAG = { bench: 'agent-sandbox-bench' };

// All three must be passed together. The SDK then uses them and never reads VERCEL_OIDC_TOKEN,
// VERCEL_TOKEN, VERCEL_TEAM_ID or VERCEL_PROJECT_ID (getCredentials in dist/utils/get-credentials.js).
function credentials() {
  return {
    token: need('BENCH_VERCEL_TOKEN'),
    teamId: need('BENCH_VERCEL_TEAM_ID'),
    projectId: need('BENCH_VERCEL_PROJECT_ID'),
  };
}

function isNotFound(err: unknown): boolean {
  return err instanceof APIError && err.response.status === 404;
}

// delete() also removes the sandbox's snapshots, which count against Hobby's 15 GB of snapshot storage.
async function remove(sb: VercelSandbox): Promise<void> {
  try {
    await sb.delete({ deleteOrphanSnapshots: true });
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

interface Handle extends Sandbox {
  raw: VercelSandbox;
}

function wrap(raw: VercelSandbox): Handle {
  return {
    id: raw.name,
    raw,
    async exec(command, opts) {
      const r = await raw.runCommand({ cmd: 'sh', args: ['-c', command], timeoutMs: opts?.timeoutMs });
      const [stdout, stderr] = await Promise.all([r.stdout(), r.stderr()]);
      return { stdout, stderr, exitCode: r.exitCode };
    },
    destroy: () => remove(raw),
  };
}

const provider: Provider = {
  slug: 'vercel-sandbox',
  name: 'Vercel Sandbox',
  sdkPackage: '@vercel/sandbox',
  env: ['BENCH_VERCEL_TOKEN', 'BENCH_VERCEL_TEAM_ID', 'BENCH_VERCEL_PROJECT_ID'],
  config: 'Default image vercel/sandbox/universal (Ubuntu with Node.js 24, npm and git), 2 vCPU / 4 GB, default region iad1 (US East).',

  async create() {
    const raw = await VercelSandbox.create({
      ...credentials(),
      name: benchName(),
      tags: TAG,
      // 2048 MB of memory per vCPU.
      resources: { vcpus: 2 },
      // A 15-minute task plus some margin; a leaked sandbox stops on its own after this (Hobby allows 45 minutes).
      timeout: 20 * 60 * 1000,
    });
    return wrap(raw);
  },

  // Sandboxes are persistent by default: stop() ends the session and snapshots the filesystem, and
  // resuming starts a new VM from that snapshot. Vercel's docs say running processes are not restored,
  // so memory is lost and only the disk is kept. There is no pause that keeps memory.
  pause: {
    kind: 'explicit',
    async pause(sb) {
      await (sb as Handle).raw.stop();
    },
    async resume(sb) {
      return wrap(await VercelSandbox.get({ ...credentials(), name: (sb as Handle).raw.name, resume: true }));
    },
  },

  async cleanup() {
    const creds = credentials();
    // Collect first, so deleting does not shift the pages we are reading.
    const found = await (await VercelSandbox.list({ ...creds, tags: TAG })).toArray();
    for (const s of found) {
      try {
        await remove(await VercelSandbox.get({ ...creds, name: s.name }));
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    return found.length;
  },
};

export default provider;
