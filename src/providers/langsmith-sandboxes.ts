import { Client } from 'langsmith';
import { LangSmithResourceNotFoundError, Sandboxes, type Sandbox as LangSmithSandbox } from 'langsmith/sandbox';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// LangSmith Cloud GCP US, the SDK's own default endpoint, passed explicitly.
const API_URL = 'https://api.smith.langchain.com';
const SANDBOX_ENDPOINT = `${API_URL}/api/v2/sandboxes`;
// 20 minutes: room for the 15-minute task. A leaked sandbox stops after 20 idle minutes and is deleted
// 10 minutes after it stops. Both values must be multiples of 60.
const LIFETIME_MS = 20 * 60_000;
const IDLE_TTL_SEC = 20 * 60;
const DELETE_AFTER_STOP_SEC = 10 * 60;
const GIB = 1024 ** 3;
const TAG = { bench: 'agent-sandbox-bench' };
const BENCH_NAME = /^bench-[0-9a-z]+-[0-9a-z]{1,4}$/;

// One client per process, made on first use. The key and endpoint are passed explicitly, so neither the
// sandbox client nor the main Client reads LANGSMITH_API_KEY, LANGCHAIN_API_KEY, LANGSMITH_ENDPOINT or
// a `langsmith auth login` profile for them; with its own apiKey the sandbox client sends only X-Api-Key.
let client: Sandboxes | undefined;
function api(): Sandboxes {
  if (!client) {
    const apiKey = need('BENCH_LANGSMITH_API_KEY');
    const main = new Client({ apiKey, apiUrl: API_URL, debug: false });
    client = new Sandboxes({ client: main, apiKey, apiEndpoint: SANDBOX_ENDPOINT });
  }
  return client;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class LangSmithBox implements Sandbox {
  readonly id: string;
  constructor(readonly inner: LangSmithSandbox) {
    // Every API call addresses a sandbox by name; the name is unique per workspace.
    this.id = inner.name;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    // run() streams over SSE through /bin/bash and returns the exit code; its own default timeout is 60 s.
    const r = await this.inner.run(command, { timeout: Math.ceil((opts?.timeoutMs ?? LIFETIME_MS) / 1000) });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exit_code };
  }

  async destroy() {
    try {
      await this.inner.delete();
    } catch (e) {
      if (!(e instanceof LangSmithResourceNotFoundError)) throw e;
    }
  }
}

const provider: Provider = {
  slug: 'langsmith-sandboxes',
  name: 'LangSmith Sandboxes',
  sdkPackage: 'langsmith',
  env: ['BENCH_LANGSMITH_API_KEY'],
  config: "Default 'system/default' snapshot (Ubuntu 26.04 with Node.js 24 and git), 2 vCPU / 4 GiB, LangSmith Cloud US (GCP) region.",

  async create() {
    const inner = await api().createSandbox({
      name: benchName(),
      labels: TAG,
      vCpus: 2,
      memBytes: 4 * GIB,
      idleTtlSeconds: IDLE_TTL_SEC,
      deleteAfterStopSeconds: DELETE_AFTER_STOP_SEC,
      // Needed for the pause test: without it a stop keeps only the filesystem.
      preserveMemoryOnStop: true,
      // Seconds the server may take to make the sandbox ready (SDK default 30); waitForReady is on by default.
      timeout: 120,
    });
    return new LangSmithBox(inner);
  },

  pause: {
    kind: 'explicit',
    // With preserveMemoryOnStop the docs promise a voluntary stop suspends the sandbox's memory, so the next
    // start resumes running processes instead of cold-booting (saved memory is kept 7 days). Persistent
    // sandboxes (the default) keep their filesystem across a stop either way.
    async pause(sb) {
      const box = sb as LangSmithBox;
      await box.inner.stop();
      // stop() returns once the request is accepted; wait until the provider reports "stopped" so the
      // start that follows does not race a stop still in progress.
      for (;;) {
        const { status, status_message } = await api().getSandboxStatus(box.inner.name);
        if (status === 'stopped') return;
        if (status === 'failed') throw new Error(`sandbox failed while stopping: ${status_message ?? ''}`);
        await sleep(250);
      }
    },
    // start() posts a start and polls the status (every ~1 s) until "ready"; it updates the handle in place.
    async resume(sb) {
      await (sb as LangSmithBox).inner.start({ timeout: 170 });
      return sb;
    },
  },

  async cleanup() {
    // One page is enough: the Developer plan allows at most 10 sandboxes.
    const leftovers = (await api().listSandboxes()).filter(
      (s) => s.labels?.bench === TAG.bench || BENCH_NAME.test(s.name),
    );
    let n = 0;
    for (const s of leftovers) {
      try {
        await api().deleteSandbox(s.name);
        n++;
      } catch (e) {
        if (!(e instanceof LangSmithResourceNotFoundError)) throw e;
      }
    }
    return n;
  },
};

export default provider;
