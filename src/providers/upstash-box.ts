import { Box, BoxError } from '@upstash/box';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// Boxes run only in AWS us-east-1 (upstash.com/pricing/box). Passing apiKey and baseUrl explicitly
// stops the SDK from reading UPSTASH_BOX_API_KEY / UPSTASH_BOX_BASE_URL.
const BASE_URL = 'https://us-east-1.box.upstash.com';
const LABEL = 'bench';

function conn() {
  return { apiKey: need('BENCH_UPSTASH_BOX_API_KEY'), baseUrl: BASE_URL };
}

const boxes = new WeakMap<Sandbox, Box>();

function wrap(box: Box): Sandbox {
  const sb: Sandbox = {
    id: box.id,
    async exec(command, opts) {
      // exec.command has no timeout and cannot stop a command; the docs say to wrap it in `timeout`.
      const timeoutMs = opts?.timeoutMs;
      const line = timeoutMs
        ? `timeout -s KILL ${Math.ceil(timeoutMs / 1000)} sh -c '${command.replace(/'/g, `'\\''`)}'`
        : command;
      const start = Date.now();
      const run = await box.exec.command(line); // the SDK runs ["sh", "-c", line]
      const exitCode = run.exitCode ?? -1;
      if (timeoutMs && exitCode === 137 && Date.now() - start >= timeoutMs) {
        throw new Error(`command timed out after ${timeoutMs} ms`);
      }
      return { stdout: run.stdout, stderr: run.stderr, exitCode };
    },
    async destroy() {
      try {
        await box.delete();
      } catch (e) {
        if (!(e instanceof BoxError && e.statusCode === 404)) throw e;
      }
    },
  };
  boxes.set(sb, box);
  return sb;
}

const provider: Provider = {
  slug: 'upstash-box',
  name: 'Upstash Box',
  sdkPackage: '@upstash/box',
  env: ['BENCH_UPSTASH_BOX_API_KEY'],
  config: 'Debian "node" runtime, size small (2 vCPU, 4 GB), AWS us-east-1.',

  async create() {
    // No lifetime option exists for a standard Box: an idle box auto-pauses after 1 hour on the free plan.
    // `timeout` is the SDK's per-request wait (default 10 min); raised so the 15-minute task is not cut off.
    const box = await Box.create({
      ...conn(),
      name: benchName(),
      labels: [LABEL],
      runtime: 'node',
      size: 'small',
      timeout: 20 * 60_000,
    });
    return wrap(box);
  },

  // Upstash documents pause as keeping files only: "releases its compute resources but preserves the
  // filesystem and environment" (docs/overall/how-it-works.mdx), and the pricing FAQ says "Storage is
  // preserved, but running processes are stopped". Memory is not promised to survive.
  pause: {
    kind: 'explicit',
    async pause(sb) {
      await boxes.get(sb)!.pause();
    },
    async resume(sb) {
      const box = boxes.get(sb)!;
      await box.resume();
      return wrap(box);
    },
  },

  async cleanup() {
    const all = await Box.list(conn());
    const ids = all
      .filter((b) => b.status !== 'deleted' && (b.labels?.includes(LABEL) || b.name?.startsWith('bench-')))
      .map((b) => b.id);
    if (ids.length) await Box.delete({ ...conn(), boxIds: ids });
    return ids.length;
  },
};

export default provider;
