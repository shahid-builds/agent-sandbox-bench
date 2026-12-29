import { RemoteAPIError, Sandbox as TlSandbox, SandboxClient, SandboxNotFoundError, SandboxStatus } from '@tensorlakeai/tensorlake';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

const KEY = 'BENCH_TENSORLAKE_API_KEY';

// tensorlake/* images run commands as tl-user and start non-interactive commands in `/`,
// which tl-user cannot write to (docs.tensorlake.ai/sandboxes/tensorlake-images), so run in its home.
const WORKDIR = '/home/tl-user';

function isNotFound(err: unknown): boolean {
  return err instanceof SandboxNotFoundError || (err instanceof RemoteAPIError && err.statusCode === 404);
}

// The SDK handle behind each wrapped sandbox, so pause/resume reuse it instead of reconnecting.
const handles = new WeakMap<Sandbox, TlSandbox>();

function wrap(sb: TlSandbox): Sandbox {
  const wrapped: Sandbox = {
    id: sb.sandboxId,
    async exec(command, opts) {
      const r = await sb.run('sh', {
        args: ['-c', command],
        workingDir: WORKDIR,
        // run() takes seconds; on expiry the process is killed and exitCode is -9.
        timeout: opts?.timeoutMs === undefined ? undefined : Math.ceil(opts.timeoutMs / 1000),
      });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
    },
    async destroy() {
      try {
        await sb.terminate();
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    },
  };
  handles.set(wrapped, sb);
  return wrapped;
}

function handleOf(sb: Sandbox): TlSandbox {
  const h = handles.get(sb);
  if (!h) throw new Error('not a Tensorlake sandbox from this adapter');
  return h;
}

const provider: Provider = {
  slug: 'tensorlake',
  name: 'Tensorlake Sandboxes',
  sdkPackage: '@tensorlakeai/tensorlake',
  env: [KEY],
  config: 'Default image tensorlake/ubuntu-minimal, default size 1 vCPU / 1 GiB RAM (the free plan maximum), default region.',

  async create() {
    const sb = await TlSandbox.create({
      apiKey: need(KEY),
      // A name is required for suspend/resume; unnamed sandboxes are ephemeral and cannot suspend.
      name: benchName(),
      // Idle threshold, not wall-clock: after 15 minutes without proxied traffic a named sandbox suspends.
      timeoutSecs: 900,
    });
    return wrap(sb);
  },

  pause: {
    kind: 'explicit',
    // docs.tensorlake.ai/sandboxes/lifecycle: a suspended named sandbox "consumes no compute; state is
    // preserved for resume", and "Filesystem, memory, and running processes are preserved".
    async pause(sb) {
      await handleOf(sb).suspend(); // waits until the sandbox reports Suspended
    },
    async resume(sb) {
      await handleOf(sb).resume(); // waits until Running and refreshes the handle's proxy routing
      return sb;
    },
  },

  async cleanup() {
    const client = SandboxClient.forCloud({ apiKey: need(KEY) });
    try {
      const all = await client.list();
      let count = 0;
      for (const s of all) {
        if (!s.name?.startsWith('bench-') || s.status === SandboxStatus.TERMINATED) continue;
        try {
          await client.delete(s.sandboxId);
          count++;
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
      return count;
    } finally {
      client.close();
    }
  },
};

export default provider;
