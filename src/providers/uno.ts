// Uno Instant VMs through the REST API (https://console.uno.place/api/v1/openapi.json, https://console.uno.place/llms.txt)
// with Node's fetch. Uno has no npm SDK.
import { benchName, need, type ExecResult, type Provider, type Sandbox } from '../types.js';

const API = 'https://console.uno.place';
// Hard lifetime: the platform deletes the machine after 20 minutes whatever its state, so a leak stops on its own.
const LIFETIME_S = 20 * 60;
const POLL_MS = 250;
// Below the ~90 s after which the public hostname's proxy cuts a silent response; longer runs are long-polled.
const WAIT_S = 60;
// Stop polling on our own so a status wait cannot outlive the runner's timeout forever.
const WAIT_LIMIT_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

interface Run {
  run_id?: string;
  status?: string; // running | finished | error
  exit_code?: number | null;
  stdout?: string;
  stderr?: string;
  error_code?: string;
  box_id?: number;
}

async function api<T>(method: string, path: string, body?: unknown, timeoutMs = (WAIT_S + 30) * 1000): Promise<{ http: number; data: T }> {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${need('BENCH_UNO_API_KEY')}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  if (!r.ok) throw new ApiError(`Uno ${method} ${path.split('?')[0]}: HTTP ${r.status} ${text.slice(0, 200)}`, r.status);
  return { http: r.status, data: (text ? JSON.parse(text) : {}) as T };
}

/**
 * A run answers 200 with the result, or 202 while it still executes. Then long-poll GET .../runs/{run_id}, which
 * returns the moment the run turns terminal (finished or error), so it is as prompt as polling every 250 ms.
 */
async function finish(boxId: number | string, http: number, first: Run, timeoutMs: number): Promise<ExecResult> {
  const deadline = Date.now() + timeoutMs + 30_000;
  let run = first;
  if (http === 202 || run.status === 'running') {
    if (!run.run_id) throw new Error(`Uno run on box ${boxId} was accepted without a run_id`);
    while (run.status !== 'finished' && run.status !== 'error') {
      if (Date.now() > deadline) throw new Error(`Uno run ${run.run_id} still running after ${Math.round(timeoutMs / 1000)} s`);
      run = (await api<Run>('GET', `/api/v1/boxes/${boxId}/runs/${run.run_id}?wait_s=${WAIT_S}`)).data;
    }
  }
  // error: the run closed without a process exit (wake failure, exec channel down); details are in stderr.
  if (run.status === 'error') throw new Error(`Uno run failed (${run.error_code ?? 'error'}): ${(run.stderr ?? '').slice(0, 200)}`);
  return { stdout: run.stdout ?? '', stderr: run.stderr ?? '', exitCode: run.exit_code ?? -1 };
}

/** Poll GET /api/v1/boxes/{id} every 250 ms until its status is `want`. */
async function waitFor(id: string, want: string) {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    const { data } = await api<{ status?: string }>('GET', `/api/v1/boxes/${id}`);
    if (data.status === want) return;
    if (data.status === 'error') throw new Error(`Uno box ${id} is in error, waiting for ${want}`);
    if (Date.now() > deadline) throw new Error(`Uno box ${id} still ${data.status} after ${WAIT_LIMIT_MS / 1000} s`);
    await sleep(POLL_MS);
  }
}

class UnoBox implements Sandbox {
  constructor(readonly id: string) {}

  async exec(command: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? LIFETIME_S * 1000;
    const { http, data } = await api<Run>('POST', `/api/v1/boxes/${this.id}/run`, {
      // Inline POSIX shell text. timeout_s sends TERM to the command (KILL 5 s later); the API's default is 60 s.
      script: command,
      timeout_s: Math.min(3600, Math.max(1, Math.ceil(timeoutMs / 1000))),
      // keep: a running box stays running after the command.
      shutdown: 'keep',
      wait_s: WAIT_S,
    });
    return finish(this.id, http, data, timeoutMs);
  }

  async destroy() {
    try {
      await api('DELETE', `/api/v1/boxes/${this.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return;
      throw e;
    }
  }
}

const provider: Provider = {
  slug: 'uno',
  name: 'Uno',
  sdkPackage: 'REST API via fetch',
  env: ['BENCH_UNO_API_KEY'],
  config: "Base agent image (Ubuntu 24.04 with Node.js, Python and git), 2 vCPU / 4 GiB Instant VM, the plan's region (Amsterdam; the US region is fully booked).",

  async create() {
    const name = benchName();
    // Machines as functions: one call creates an Instant VM from the base agent image and runs a command in it.
    // The API has no create without a command, so it runs `true`; shutdown manual keeps the VM awake afterwards.
    const { http, data } = await api<Run>('POST', '/api/v1/machines/run', {
      name,
      instance_key: name,
      ram_mb: 4096,
      vcpu: 2,
      expires_in_s: LIFETIME_S,
      cmd: 'true',
      shutdown: 'manual',
      timeout_s: 60,
      wait_s: WAIT_S,
    });
    if (data.box_id == null) throw new Error(`Uno machines/run answered without a box_id: ${JSON.stringify(data).slice(0, 200)}`);
    const box = new UnoBox(String(data.box_id));
    try {
      const r = await finish(box.id, http, data, 60_000);
      if (r.exitCode !== 0) throw new Error(`Uno first command exited ${r.exitCode}: ${r.stderr.slice(0, 200)}`);
    } catch (e) {
      await box.destroy().catch(() => {});
      throw e;
    }
    return box;
  },

  pause: {
    kind: 'explicit',
    // Sleep (to disk, the default mode) writes a paired Firecracker memory + disk checkpoint and frees the host RAM;
    // wake restores that pair. The docs promise memory and running programs are kept, except that wake cold-boots
    // the saved disk when it finds the pair incomplete or corrupt.
    async pause(sb) {
      const { data } = await api<{ status?: string }>('POST', `/api/v1/boxes/${sb.id}/sleep`);
      if (data.status !== 'sleeping') await waitFor(sb.id, 'sleeping');
    },
    async resume(sb) {
      const { data } = await api<{ status?: string }>('POST', `/api/v1/boxes/${sb.id}/wake`);
      if (data.status !== 'running') await waitFor(sb.id, 'running');
      return sb;
    },
  },

  async cleanup() {
    const { data } = await api<{ boxes?: { id: number; name?: string }[] }>('GET', '/api/v1/boxes');
    const ours = (data.boxes ?? []).filter((b) => b.name?.startsWith('bench-'));
    for (const b of ours) await new UnoBox(String(b.id)).destroy();
    return ours.length;
  },
};

export default provider;
