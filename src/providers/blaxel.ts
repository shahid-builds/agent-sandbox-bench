import { SandboxInstance, getSandbox, initialize } from '@blaxel/core';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// Blaxel puts an idle sandbox on standby after about 15 s without a connection
// (https://docs.blaxel.ai/Sandboxes/Overview, "Standby mode").
const IDLE_SECONDS = 15;

// Pass our credentials to the SDK so it never needs BL_API_KEY, BL_WORKSPACE or ~/.blaxel/config.yaml.
function init(): void {
  initialize({ workspace: need('BENCH_BLAXEL_WORKSPACE'), apiKey: need('BENCH_BLAXEL_API_KEY') });
}

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function isNotFound(e: unknown): boolean {
  const err = e as { code?: unknown; status?: unknown; error?: unknown; message?: unknown } | undefined;
  return err?.code === 404 || err?.status === 404 || /not.?found/i.test(`${err?.error ?? err?.message ?? ''}`);
}

class BlaxelSandbox implements Sandbox {
  readonly id: string;
  constructor(readonly inst: SandboxInstance) {
    this.id = inst.metadata.name!;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    const r = await this.inst.process.exec({
      command: `sh -c ${quote(command)}`,
      waitForCompletion: true,
      // Seconds; the sandbox kills the process when it runs out.
      timeout: opts?.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : undefined,
      // With a log callback the SDK streams the result, so the edge's 120 s limit on held requests does not apply.
      onLog: () => {},
    });
    // A killed or still running process must not look like a success.
    const exitCode = r.status === 'completed' || r.status === 'failed' ? r.exitCode : r.exitCode || -1;
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode };
  }

  async destroy() {
    try {
      await SandboxInstance.delete(this.id);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
}

const provider: Provider = {
  slug: 'blaxel',
  name: 'Blaxel',
  sdkPackage: '@blaxel/core',
  env: ['BENCH_BLAXEL_API_KEY', 'BENCH_BLAXEL_WORKSPACE'],
  config: 'Default image blaxel/base-image:latest (Alpine with Node.js 22 and git), 4 GB RAM with 2 vCPU, region us-pdx-1 (Oregon).',

  async create() {
    init();
    const inst = await SandboxInstance.create({
      name: benchName(),
      image: 'blaxel/base-image:latest',
      memory: 4096, // CPU follows memory: 4096 MB is 2 vCPU.
      region: 'us-pdx-1',
      ttl: '20m', // deleted 20 min after creation, active or not; enough for the 15-minute task
    });
    return new BlaxelSandbox(inst);
  },

  // Docs: standby snapshots the whole state, memory included, so running processes and files survive
  // and resume where they were (https://docs.blaxel.ai/Sandboxes/Overview, "Standby mode").
  pause: {
    kind: 'explicit',
    async pause(sb) {
      const system = (sb as BlaxelSandbox).inst.system;
      // POST /standby on the sandbox API (postStandby in the SDK's generated sandbox client, not re-exported).
      // A 202 only means accepted: the host ignores it in some cases and the sandbox then goes on standby
      // once idle, so wait for the control plane to report STANDBY.
      await system.client.post({ url: '/standby', baseUrl: system.url, throwOnError: true });
      const deadline = Date.now() + (IDLE_SECONDS + 120) * 1000;
      for (;;) {
        const { data } = await getSandbox({ path: { sandboxName: sb.id }, throwOnError: true });
        if (data.state === 'STANDBY') return;
        if (Date.now() > deadline) throw new Error(`sandbox ${sb.id} still ${data.state ?? 'unknown'} after ${IDLE_SECONDS + 120} s`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
    async resume(sb) {
      const system = (sb as BlaxelSandbox).inst.system;
      // POST /resume wakes a sandbox in standby (postResume in the generated sandbox client).
      await system.client.post({ url: '/resume', baseUrl: system.url, throwOnError: true });
      return sb;
    },
  },

  async cleanup() {
    init();
    const page = await SandboxInstance.list({ q: 'bench-', limit: 200 });
    const all = await page.autoPagingToArray({ limit: 10_000 });
    let n = 0;
    for (const s of all) {
      const name = s.metadata.name ?? '';
      if (!name.startsWith('bench-')) continue;
      try {
        await SandboxInstance.delete(name);
        n++;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    return n;
  },
};

export default provider;
