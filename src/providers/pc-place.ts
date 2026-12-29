// PC Place through its E2B-compatible API (https://pc.place/docs/e2b.md): E2B's own SDK with PC Place's domain.
// Create, commands, pause, connect (resume), list and kill are all listed under "What works" there.
import { CommandExitError, Sandbox as E2BSandbox, type ConnectionOpts } from 'e2b';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// 20 minutes: room for the 15-minute task; the default onTimeout 'kill' then removes a leaked sandbox.
const LIFETIME_MS = 20 * 60_000;
// A leaked paused sandbox is deleted after its paused retention; the docs say "an hour or more".
const PAUSED_RETENTION_MS = 60 * 60_000;
// The docs say a create can pass the SDK's 60-second request limit when no ready machine is waiting
// and suggest requestTimeoutMs: 120_000.
const CREATE_REQUEST_TIMEOUT_MS = 120_000;
const TAG = { bench: 'agent-sandbox-bench' };

// Every connection setting the SDK would otherwise read from E2B_API_KEY, E2B_DOMAIN, E2B_API_URL or E2B_DEBUG.
// apiUrl is what the SDK derives from the domain (`https://api.${domain}`), set here so E2B_API_URL cannot win.
function conn(): ConnectionOpts {
  // E2B_SANDBOX_URL would send every command to that address instead of the sandbox's own host.
  if (process.env.E2B_SANDBOX_URL) throw new Error('unset E2B_SANDBOX_URL: the e2b SDK would send commands there');
  return { apiKey: need('BENCH_PCPLACE_API_KEY'), domain: 'on.pc.place', apiUrl: 'https://api.on.pc.place', debug: false };
}

class PCPlaceBox implements Sandbox {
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
  slug: 'pc-place',
  name: 'PC Place',
  sdkPackage: 'e2b',
  env: ['BENCH_PCPLACE_API_KEY'],
  config: "Default 'base' template (Ubuntu 26.04 VM with git and Node.js, 1 vCPU / 1 GB), US data centers (Virginia or Texas).",
  // Free credit without a card allows 30 new PCs or sandboxes in 24 hours (https://pc.place/docs/limits.md);
  // The runner stops after 30 creates (all used for cold starts), and any test run counts against the same 24 hours.
  createsPerDay: 30,

  async create() {
    const inner = await E2BSandbox.create({
      ...conn(),
      requestTimeoutMs: CREATE_REQUEST_TIMEOUT_MS,
      timeoutMs: LIFETIME_MS,
      metadata: { ...TAG, name: benchName() },
      lifecycle: { pausedRetentionMs: PAUSED_RETENTION_MS },
    });
    return new PCPlaceBox(inner);
  },

  pause: {
    kind: 'explicit',
    // The docs: "A pause always keeps memory and disk" and "A paused sandbox keeps its running programs,
    // memory and files"; a pause that keeps only the files is refused.
    async pause(sb) {
      await (sb as PCPlaceBox).inner.pause();
    },
    // connect() resumes a paused sandbox (onResume defaults to 'restore', the memory snapshot).
    async resume(sb) {
      return new PCPlaceBox(await E2BSandbox.connect(sb.id, { ...conn(), timeoutMs: LIFETIME_MS }));
    },
  },

  async cleanup() {
    const opts = conn();
    // Both states named, so a server default that differs from E2B's cannot skip paused leftovers.
    const pages = E2BSandbox.list({ ...opts, query: { metadata: TAG, state: ['running', 'paused'] } });
    const ids: string[] = [];
    while (pages.hasNext) for (const s of await pages.nextItems()) ids.push(s.sandboxId);
    let n = 0;
    for (const id of ids) if (await E2BSandbox.kill(id, opts)) n++;
    return n;
  },
};

export default provider;
