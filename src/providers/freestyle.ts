import { Freestyle, FreestyleApiError, type Vm } from 'freestyle';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

const KEY = 'BENCH_FREESTYLE_API_KEY';

// Exec timeout when the caller gives none. Freestyle's own default is 30 s; 5 minutes is the documented
// maximum on guest agents without native long-exec support (freestyle.sh/docs/vms).
const DEFAULT_EXEC_TIMEOUT_MS = 300_000;

function client(): Freestyle {
  return new Freestyle({ apiKey: need(KEY) });
}

function isNotFound(err: unknown): boolean {
  return err instanceof FreestyleApiError && err.status === 404;
}

function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

function wrap(vm: Vm): Sandbox {
  return {
    id: vm.id,
    async exec(command, opts) {
      const r = await vm.exec({
        command: `sh -c ${shQuote(command)}`,
        timeoutMs: opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      });
      // statusCode is null when Freestyle killed the command at its timeout; report 124 like timeout(1).
      return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.statusCode ?? 124 };
    },
    async destroy() {
      try {
        await vm.delete();
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    },
  };
}

const provider: Provider = {
  slug: 'freestyle',
  name: 'Freestyle',
  sdkPackage: 'freestyle',
  env: [KEY],
  config: 'Base snapshot freestyle/ubuntu-sm (Ubuntu 24.04 with git and Node.js LTS), 2 vCPU / 4 GiB RAM / 16 GB disk, default region.',

  async create() {
    const { vm } = await client().vms.create({
      // ubuntu-sm is the default Ubuntu image at 2 vCPU / 4 GiB; the platform default is 4 vCPU / 8 GiB.
      snapshotId: 'freestyle/ubuntu-sm',
      slug: benchName(),
      metadata: { harness: 'agent-sandbox-bench' },
      // Deleted 20 minutes after creation whatever it is doing, so a leaked VM goes away on its own.
      ttlSeconds: 1200,
      // Outbound Internet for git clone and npm install; nothing inbound.
      firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] },
    });
    return wrap(vm);
  },

  pause: {
    kind: 'explicit',
    // freestyle.sh/docs/vms/lifecycle: "Pausing freezes the VM and saves its memory. Starting it again
    // resumes the same processes at the same point, with open files and in-memory state intact."
    async pause(sb) {
      await client().vms.ref(sb.id).pause();
    },
    async resume(sb) {
      const vm = client().vms.ref(sb.id);
      await vm.start(); // "Boot a stopped VM, or resume a paused one."
      return wrap(vm);
    },
  },

  async cleanup() {
    const fs = client();
    const { vms } = await fs.vms.list({ metadata: 'harness:agent-sandbox-bench', limit: 100 });
    let count = 0;
    for (const v of vms) {
      if (!v.slug?.startsWith('bench-')) continue;
      try {
        await fs.vms.delete(v.id);
        count++;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    return count;
  },
};

export default provider;
