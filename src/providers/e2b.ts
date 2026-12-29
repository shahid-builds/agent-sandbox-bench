import { CommandExitError, Sandbox as E2BSandbox, type ConnectionOpts } from 'e2b';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// 20 minutes: room for the 15-minute task; the default onTimeout 'kill' then removes a leaked sandbox.
const LIFETIME_MS = 20 * 60_000;
// A leaked paused sandbox is kept forever unless it has a paused retention; 1 hour is the minimum.
const PAUSED_RETENTION_MS = 60 * 60_000;
const TAG = { bench: 'agent-sandbox-bench' };

// Every connection setting the SDK would otherwise read from E2B_API_KEY, E2B_DOMAIN, E2B_API_URL or E2B_DEBUG.
function conn(): ConnectionOpts {
  return { apiKey: need('BENCH_E2B_API_KEY'), domain: 'e2b.app', apiUrl: 'https://api.e2b.app', debug: false };
}

class E2BBox implements Sandbox {
  readonly id: string;
  constructor(readonly inner: E2BSandbox) {
    this.id = inner.sandboxId;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    try {
      // The SDK's shell, `/bin/bash -l -c`, so the login profile's PATH applies. Its default timeout is 60 s.
      const r = await this.inner.commands.run(command, { timeoutMs: opts?.timeoutMs ?? LIFETIME_MS });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
    } catch (e) {
      // run() throws CommandExitError for a non-zero exit; a timeout throws TimeoutError and is rethrown.
      if (e instanceof CommandExitError) return { stdout: e.stdout, stderr: e.stderr, exitCode: e.exitCode };
      throw e;
    }
  }

  async destroy() {
    // kill() resolves false when the sandbox is already gone.
    await this.inner.kill();
  }
}

const provider: Provider = {
  slug: 'e2b',
  name: 'E2B',
  sdkPackage: 'e2b',
  env: ['BENCH_E2B_API_KEY'],
  config: "Default 'base' template (Debian with Node.js and git, 2 vCPU / 512 MiB), default region.",

  async create() {
    const inner = await E2BSandbox.create({
      ...conn(),
      timeoutMs: LIFETIME_MS,
      metadata: { ...TAG, name: benchName() },
      lifecycle: { pausedRetentionMs: PAUSED_RETENTION_MS },
    });
    return new E2BBox(inner);
  },

  pause: {
    kind: 'explicit',
    // The default pause mode is 'full': the docs promise the filesystem and memory are saved,
    // so running processes survive and continue after resume.
    async pause(sb) {
      await (sb as E2BBox).inner.pause();
    },
    // connect() resumes a paused sandbox by restoring its memory snapshot (onResume defaults to 'restore').
    async resume(sb) {
      return new E2BBox(await E2BSandbox.connect(sb.id, { ...conn(), timeoutMs: LIFETIME_MS }));
    },
  },

  async cleanup() {
    const opts = conn();
    // Lists running and paused sandboxes by default.
    const pages = E2BSandbox.list({ ...opts, query: { metadata: TAG } });
    const ids: string[] = [];
    while (pages.hasNext) for (const s of await pages.nextItems()) ids.push(s.sandboxId);
    let n = 0;
    for (const id of ids) if (await E2BSandbox.kill(id, opts)) n++;
    return n;
  },
};

export default provider;
