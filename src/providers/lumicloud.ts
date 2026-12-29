// LumiCloud, now named LumiCage, through its E2B-compatible API (https://lumicage.com/compatibility):
// E2B's own SDK with LumiCage's domain. Create, connect, kill, commands, pause and resume, metadata and
// listing by metadata and state are all listed as supported and run daily there.
import { CommandExitError, Sandbox as E2BSandbox, type ConnectionOpts } from 'e2b';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// 20 minutes: room for the 15-minute task (the Base plan's longest run is 1 hour); the default
// onTimeout 'kill' then removes a leaked running sandbox. LumiCage documents no paused retention:
// a paused sandbox is kept until it is killed, so cleanup() also kills paused leftovers.
const LIFETIME_MS = 20 * 60_000;
const TAG = { bench: 'agent-sandbox-bench' };

// Every connection setting the SDK would otherwise read from E2B_API_KEY, E2B_DOMAIN, E2B_API_URL or E2B_DEBUG.
// The API host is the one in LumiCage's own curl examples (https://api.lumicage.dev).
function conn(): ConnectionOpts {
  // E2B_SANDBOX_URL would send every command to that address instead of the sandbox's own host.
  if (process.env.E2B_SANDBOX_URL) throw new Error('unset E2B_SANDBOX_URL: the e2b SDK would send commands there');
  return { apiKey: need('BENCH_LUMICLOUD_API_KEY'), domain: 'lumicage.dev', apiUrl: 'https://api.lumicage.dev', debug: false };
}

class LumiBox implements Sandbox {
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
  slug: 'lumicloud',
  name: 'LumiCloud (LumiCage)',
  sdkPackage: 'e2b',
  env: ['BENCH_LUMICLOUD_API_KEY'],
  config: "Default 'base' template (E2B's base image with git and Node.js, 2 vCPU / 1 GiB), Singapore, the only region.",

  async create() {
    const inner = await E2BSandbox.create({
      ...conn(),
      timeoutMs: LIFETIME_MS,
      metadata: { ...TAG, name: benchName() },
    });
    return new LumiBox(inner);
  },

  pause: {
    kind: 'explicit',
    // The docs: "A paused sandbox keeps its memory, files and processes until you delete it". The SDK's
    // default pause is the full one; only on_resume="reboot" or a filesystem-only snapshot drops memory.
    async pause(sb) {
      await (sb as LumiBox).inner.pause();
    },
    // connect() resumes a paused sandbox by restoring its memory snapshot (onResume defaults to 'restore').
    async resume(sb) {
      return new LumiBox(await E2BSandbox.connect(sb.id, { ...conn(), timeoutMs: LIFETIME_MS }));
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
