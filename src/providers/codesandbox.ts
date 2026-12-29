import { CodeSandbox, VMTier } from '@codesandbox/sdk';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// The SDK's .d.ts files use extensionless imports that NodeNext cannot resolve, so SandboxClient,
// CommandError and SandboxInfo are not visible to tsc. These are the parts of them this file uses
// (dist/esm/SandboxClient/commands.d.ts, dist/esm/types.d.ts).
interface SandboxClient {
  commands: { runBackground(command: string): Promise<{ waitUntilComplete(): Promise<string>; kill(): Promise<void> }> };
  dispose(): void;
}
interface SandboxInfo {
  id: string;
  title?: string;
  tags: string[];
}
/** CommandError: thrown by waitUntilComplete() when the command exits non-zero. */
function commandError(e: unknown): { exitCode: number; output: string } | undefined {
  return e instanceof Error && 'exitCode' in e && 'output' in e
    ? { exitCode: Number(e.exitCode), output: String(e.output) }
    : undefined;
}

const TAG = 'bench';

// Passing the token and baseUrl explicitly stops the SDK from reading CSB_API_KEY, TOGETHER_API_KEY or
// CSB_BASE_URL. The base URL follows the SDK's own rule for the token prefix (getInferredBaseUrl).
function sdk() {
  const key = need('BENCH_CSB_API_KEY');
  const baseUrl = key.startsWith('csb_') ? 'https://api.codesandbox.io' : 'https://api.together.ai/csb/sdk';
  return new CodeSandbox(key, { baseUrl });
}

const clients = new WeakMap<Sandbox, SandboxClient>();

function wrap(id: string, client: SandboxClient): Sandbox {
  const sb: Sandbox = {
    id,
    async exec(command, opts) {
      // commands run through `bash -c` in a terminal shell, so stdout and stderr arrive as one stream.
      const cmd = await client.commands.runBackground(command);
      let timer: NodeJS.Timeout | undefined;
      try {
        const done = cmd.waitUntilComplete();
        const output = opts?.timeoutMs
          ? await Promise.race([
              done,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`command timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs);
              }),
            ])
          : await done;
        return { stdout: output, stderr: '', exitCode: 0 };
      } catch (e) {
        const failed = commandError(e);
        if (failed) return { stdout: failed.output, stderr: '', exitCode: failed.exitCode };
        await cmd.kill().catch(() => {});
        throw e;
      } finally {
        clearTimeout(timer);
      }
    },
    async destroy() {
      client.dispose();
      try {
        await sdk().sandboxes.delete(id);
      } catch (e) {
        if (!String(e).includes('not found')) throw e;
      }
    },
  };
  clients.set(sb, client);
  return sb;
}

const provider: Provider = {
  slug: 'codesandbox',
  name: 'CodeSandbox',
  sdkPackage: '@codesandbox/sdk',
  env: ['BENCH_CSB_API_KEY'],
  // Free Build plan: at most 20 new sandboxes an hour (codesandbox.io/pricing), so space creates 3 min 10 s apart.
  minCreateIntervalMs: 190_000,
  config: 'Default universal template, Nano VM tier (2 vCPU, 4 GiB, 10 credits an hour), US location hint.',

  async create() {
    // Default template is the universal devcontainer image (git, node, npm). The 900 s hibernation
    // timeout lets a 15-minute task finish even if the VM sees no activity, and stops leaked VMs.
    const sandbox = await sdk().sandboxes.create({
      title: benchName(),
      tags: [TAG],
      vmTier: VMTier.Nano,
      ipcountry: 'US',
      hibernationTimeoutSeconds: 900,
    });
    const client: SandboxClient = await sandbox.connect();
    return wrap(sandbox.id, client);
  },

  // CodeSandbox docs: "By default, when a Sandbox is hibernated, a memory snapshot is created", and a
  // resume from it restores "Memory and disk from snapshot" (docs/sdk/core-concepts). If the snapshot
  // has expired the VM boots clean and memory is lost (Sandboxes.resume JSDoc in the SDK).
  pause: {
    kind: 'explicit',
    async pause(sb) {
      clients.get(sb)?.dispose(); // stop the client's auto-reconnect before the VM sleeps
      await sdk().sandboxes.hibernate(sb.id);
    },
    async resume(sb) {
      const sandbox = await sdk().sandboxes.resume(sb.id);
      const client: SandboxClient = await sandbox.connect();
      return wrap(sandbox.id, client);
    },
  },

  async cleanup() {
    const api = sdk();
    const { sandboxes }: { sandboxes: SandboxInfo[] } = await api.sandboxes.list({ tags: [TAG], limit: 200, pagination: { page: 1, pageSize: 50 } });
    const ids = sandboxes.filter((s) => s.tags.includes(TAG) || s.title?.startsWith('bench-')).map((s) => s.id);
    for (const id of ids) await api.sandboxes.delete(id);
    return ids.length;
  },
};

export default provider;
