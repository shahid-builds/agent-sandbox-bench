// CreateOS Sandbox through its REST API (https://createos.sh/docs/Sandbox/REST-API/Overview/) with Node's fetch.
// CreateOS also publishes an official TypeScript SDK, @nodeops-createos/sandbox, over the same API.
import { benchName, need, type ExecResult, type Provider, type Sandbox } from '../types.js';

const API = 'https://api.sb.createos.sh';
// 20 minutes from first running, paused time included; the platform then destroys a leaked sandbox.
const LIFETIME_MIN = 20;
const LABELS = { bench: 'agent-sandbox-bench' };
// The free plan's largest shape is 1 vCPU / 1 GB (https://createos.sh/docs/Sandbox/Limits/).
const SHAPE = 's-1vcpu-1gb';
// Ordinary creates must name a rootfs; the catalog default is alpine:3.20 (no git or Node.js).
// devbox:1 is Ubuntu 24.04 with Node.js 24, git and the usual build tools.
const ROOTFS = 'devbox:1';
const POLL_MS = 250;
// Stop polling on our own so a status wait cannot outlive the runner's timeout forever.
const WAIT_LIMIT_MS = 10 * 60_000;
const BAD = ['error', 'failed', 'destroying', 'destroyed'];
const GONE = ['destroyed', 'failed'];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

interface View {
  id: string;
  name?: string;
  status?: string;
  labels?: Record<string, string>;
}

// Every response is a JSend envelope: {"status": "success", "data": ...}.
async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(API + path, {
    method,
    headers: { 'X-Api-Key': need('BENCH_CREATEOS_API_KEY'), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await r.text();
  if (!r.ok) throw new ApiError(`CreateOS ${method} ${path.split('?')[0]}: HTTP ${r.status} ${text.slice(0, 200)}`, r.status);
  return (text ? JSON.parse(text).data : undefined) as T;
}

/** Poll GET /v1/sandboxes/{id} every 250 ms until the status is `want`. */
async function waitFor(id: string, want: string, bad: string[]): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    const s = await api<View>('GET', `/v1/sandboxes/${id}`);
    if (s.status === want) return;
    if (s.status && bad.includes(s.status)) throw new Error(`CreateOS sandbox ${id} is ${s.status}, waiting for ${want}`);
    if (Date.now() > deadline) throw new Error(`CreateOS sandbox ${id} still ${s.status} after ${WAIT_LIMIT_MS / 1000} s`);
    await sleep(POLL_MS);
  }
}

class CreateOSBox implements Sandbox {
  constructor(readonly id: string) {}

  async exec(command: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
    // Buffered exec returns after the command exits. The API has no timeout field: an aborted request cancels the
    // command and its children. Node's fetch also gives up on a response that sends no headers for 300 s, so one
    // command longer than 5 minutes fails here (the task steps take about a minute each).
    const res = await api<{ result: { stdout?: string; stderr?: string; exit_code?: number; error?: string } }>(
      'POST',
      `/v1/sandboxes/${this.id}/exec`,
      // bash -lc, as the SDK's sh() does, so the login profile's PATH applies.
      { cmd: 'bash', args: ['-lc', command] },
      AbortSignal.timeout(opts?.timeoutMs ?? LIFETIME_MIN * 60_000),
    );
    const r = res.result;
    if (r.error) throw new Error(`CreateOS exec could not start the command: ${r.error}`);
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.exit_code ?? -1 };
  }

  async destroy() {
    try {
      // Idempotent: an already-destroyed sandbox answers 200 with status "destroyed".
      await api('DELETE', `/v1/sandboxes/${this.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return;
      throw e;
    }
    // A sandbox counts against the free plan's one-at-a-time cap until it is destroyed (or failed), so wait for that.
    const deadline = Date.now() + WAIT_LIMIT_MS;
    for (;;) {
      let s: View;
      try {
        s = await api<View>('GET', `/v1/sandboxes/${this.id}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return;
        throw e;
      }
      if (s.status && GONE.includes(s.status)) return;
      if (Date.now() > deadline) throw new Error(`CreateOS sandbox ${this.id} still ${s.status} after ${WAIT_LIMIT_MS / 1000} s`);
      await sleep(POLL_MS);
    }
  }
}

const provider: Provider = {
  slug: 'createos',
  name: 'CreateOS Sandbox',
  sdkPackage: 'REST API via fetch',
  env: ['BENCH_CREATEOS_API_KEY'],
  config: 'Image devbox:1 (Ubuntu 24.04 with Node.js 24 and git), shape s-1vcpu-1gb (1 vCPU / 1 GiB, the largest on the free plan), region us.',
  // The free plan allows 10 creates in any rolling 24 hours (https://createos.sh/docs/Sandbox/Limits/).
  createsPerDay: 10,

  async create() {
    const s = await api<View>('POST', '/v1/sandboxes', {
      shape: SHAPE,
      rootfs: ROOTFS,
      name: benchName(),
      region: 'us',
      timeout_minutes: LIFETIME_MIN,
      labels: LABELS,
    });
    const box = new CreateOSBox(s.id);
    // The create call answers once the VM has booted and its agent answered; poll only if it reports otherwise.
    if (s.status && s.status !== 'running') {
      try {
        await waitFor(s.id, 'running', BAD);
      } catch (e) {
        await box.destroy().catch(() => {});
        throw e;
      }
    }
    return box;
  },

  pause: {
    kind: 'explicit',
    // The docs promise that pause snapshots the full VM state: disk, the full RAM image (processes, open files,
    // network connections) and CPU registers. Resume restores it, possibly on another host.
    async pause(sb) {
      await api('POST', `/v1/sandboxes/${sb.id}/pause`);
      await waitFor(sb.id, 'paused', BAD);
    },
    async resume(sb) {
      await api('POST', `/v1/sandboxes/${sb.id}/resume`);
      await waitFor(sb.id, 'running', BAD);
      return sb;
    },
  },

  async cleanup() {
    const ids: string[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await api<{ data?: View[]; pagination?: { total?: number } }>('GET', `/v1/sandboxes?limit=500&offset=${offset}`);
      const items = page.data ?? [];
      for (const s of items) {
        const ours = s.labels?.bench === LABELS.bench || s.name?.startsWith('bench-');
        if (ours && !(s.status && GONE.includes(s.status))) ids.push(s.id);
      }
      if (!items.length || offset + items.length >= (page.pagination?.total ?? 0)) break;
    }
    for (const id of ids) await new CreateOSBox(id).destroy();
    return ids.length;
  },
};

export default provider;
