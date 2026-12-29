import { Daytona } from '@daytona/sdk';
import { NotFoundError, type Sandbox as DaytonaSandbox } from '@daytona/sdk/v2';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// The platform default image (daytona-base: Debian 13, Python 3.12) has neither git nor Node.js, so the
// official Docker Hub node:22 image (Debian with git) is imported once under this name. An import is not a build.
const NODE_REF = 'node:22';
const IMAGE = 'bench-node22';
// 20 minutes: room for the 15-minute task; the timeout re-arms on every resume and then deletes the sandbox.
const LIFETIME_SECONDS = 20 * 60;

// SDK 2.x talks to Daytona v2 only through the `v2` namespace; its API URL is https://api.daytona.com unless
// DAYTONA_V2_API_URL is set (the config has no URL field). An explicit apiKey stops it reading
// DAYTONA_API_KEY and DAYTONA_JWT_TOKEN; otelEnabled stops it reading DAYTONA_OTEL_ENABLED.
let client: Daytona | undefined;
function v2() {
  client ??= new Daytona({ apiKey: need('BENCH_DAYTONA_API_KEY'), otelEnabled: false });
  return client.v2;
}

// A repeated identical pull returns the existing image, so only the first create of a process waits for it.
let imageReady: Promise<unknown> | undefined;

function isNotFound(e: unknown): boolean {
  return e instanceof NotFoundError || (e as { statusCode?: unknown } | undefined)?.statusCode === 404;
}

class DaytonaBox implements Sandbox {
  readonly id: string;
  constructor(readonly inner: DaytonaSandbox) {
    this.id = inner.id;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    // A string runs through the sandbox shell (bash, else sh).
    const seconds = opts?.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : undefined;
    const r = await this.inner.exec(command, {
      // The server kills the process tree at this deadline; the client waits a little longer for that result.
      executionTimeoutSeconds: seconds,
      timeoutSeconds: seconds === undefined ? undefined : seconds + 10,
    });
    if (r.exitCode === undefined) throw new Error(`command ended without an exit code (${r.rawReason ?? r.reason})`);
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  }

  async destroy() {
    try {
      await this.inner.delete();
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
}

const provider: Provider = {
  slug: 'daytona-v2',
  name: 'Daytona v2',
  sdkPackage: '@daytona/sdk',
  env: ['BENCH_DAYTONA_API_KEY'],
  config: "Docker Hub image node:22 (imported, not built), persistent sandbox with 2 vCPU / 4 GiB, region 'us'.",

  async create() {
    const d = v2();
    // Waits until the image is ready. A failed pull is not cached, so the next create pulls again.
    imageReady ??= d.images.pull(NODE_REF, { name: IMAGE }).catch((e) => {
      imageReady = undefined;
      throw e;
    });
    await imageReady;
    const inner = await d.create(IMAGE, {
      name: benchName(),
      labels: { bench: 'agent-sandbox-bench' },
      region: 'us',
      // 1 core = 2 vCPUs.
      resources: { cpu: 1, cpuMax: 1, memoryMib: 4096, memoryMaxMib: 4096 },
      // Pause and resume need a persistent sandbox.
      persistent: true,
      lifecyclePolicy: { timeoutSeconds: LIFETIME_SECONDS, onTimeout: 'delete' },
      // The SDK's own readiness wait (default 60 s): create returns once the sandbox is started.
      waitSeconds: 300,
    });
    return new DaytonaBox(inner);
  },

  pause: {
    kind: 'explicit',
    // The docs promise that pause() on a persistent Linux sandbox saves its memory and running processes,
    // and resume() continues them in the same boot (start() would cold boot and discard them).
    async pause(sb) {
      await (sb as DaytonaBox).inner.pause();
    },
    async resume(sb) {
      await (sb as DaytonaBox).inner.resume();
      return sb;
    },
  },

  async cleanup() {
    const d = v2();
    const found: DaytonaSandbox[] = [];
    // Search is eventually consistent; it spans every region.
    for await (const s of d.searchIter({ namePrefix: 'bench-' })) {
      if (s.state !== 'destroyed' && s.state !== 'destroying') found.push(s);
    }
    let n = 0;
    for (const s of found) {
      try {
        await s.delete();
        n++;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    return n;
  },
};

export default provider;
