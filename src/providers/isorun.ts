import { Isorun, IsorunError, type Sandbox as IsorunSandbox } from 'isorun';
import { need, type Provider, type Sandbox } from '../types.js';

// 20 minutes: room for the 15-minute task. timeoutSec is the auto-destroy timer, so a leaked sandbox
// is destroyed on its own.
const LIFETIME_SEC = 20 * 60;
// The SDK's own default image (isorun dist/index.js create()); the official node:22 image has git.
const IMAGE = 'node:22';
// Free credit is plain account credit, so create accepts a size directly; 2/4 is one of the listed shapes.
const VCPUS = 2;
const MEM_MIB = 4096;

// One client per process, made on first use: the SDK keeps a connection pool per client.
let client: Isorun | undefined;
function api(): Isorun {
  if (!client) {
    const apiKey = need('BENCH_ISORUN_API_KEY');
    // The runner URL comes from the region in the key (isorun_live_<region>_...), as the SDK derives it.
    // Passing apiUrl explicitly keeps the SDK from reading ISORUN_API_URL or ISORUN_API_KEY.
    const parts = apiKey.split('_');
    if (parts.length < 5 || parts[0] !== 'isorun' || parts[1] !== 'live') {
      throw new Error('BENCH_ISORUN_API_KEY carries no region segment (expected isorun_live_<region>_...)');
    }
    client = new Isorun({ apiKey, apiUrl: `https://run-${parts[2]}.isorun.ai` });
  }
  return client;
}

class IsorunBox implements Sandbox {
  readonly id: string;
  constructor(readonly inner: IsorunSandbox) {
    this.id = inner.id;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    // exec returns a non-zero exit code as a normal result; its own default timeout is 600 s.
    const r = await this.inner.exec(command, Math.ceil((opts?.timeoutMs ?? LIFETIME_SEC * 1000) / 1000));
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  }

  async destroy() {
    try {
      await this.inner.destroy();
    } catch (e) {
      if (e instanceof IsorunError && e.status === 404) return;
      throw e;
    }
  }
}

const provider: Provider = {
  slug: 'isorun',
  name: 'Isorun',
  sdkPackage: 'isorun',
  env: ['BENCH_ISORUN_API_KEY'],
  config: "Image 'node:22' (Debian with Node.js 22 and git), 2 vCPU / 4 GiB, in the region the API key belongs to (US account).",

  async create() {
    // Create takes no name, tag or metadata, so sandboxes cannot be labelled with benchName().
    return new IsorunBox(await api().create({ image: IMAGE, vcpus: VCPUS, memMiB: MEM_MIB, timeoutSec: LIFETIME_SEC }));
  },

  pause: {
    kind: 'explicit',
    // The lifecycle docs promise that hibernate keeps the filesystem, every memory page and running
    // processes at the same PIDs; only established outbound TCP connections are reset on resume.
    async pause(sb) {
      await (sb as IsorunBox).inner.hibernate();
    },
    // Resume keeps the same run ID, so the same handle execs again.
    async resume(sb) {
      await (sb as IsorunBox).inner.resume();
      return sb;
    },
  },

  async cleanup() {
    // Sandboxes carry no name or tag, so this deletes only active sandboxes with exactly this adapter's
    // image and size, to leave other work on the same key alone.
    const leftovers = (await api().list()).filter(
      (s) => s.vcpus === VCPUS && s.memMiB === MEM_MIB && s.image.endsWith(IMAGE),
    );
    let n = 0;
    for (const s of leftovers) {
      try {
        await s.destroy();
        n++;
      } catch (e) {
        if (!(e instanceof IsorunError && e.status === 404)) throw e;
      }
    }
    return n;
  },
};

export default provider;
