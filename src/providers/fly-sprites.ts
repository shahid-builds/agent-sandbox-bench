import { APIError, ExecError, SpritesClient, type Sprite } from '@fly/sprites';
import { benchName, need, type Provider, type Sandbox } from '../types.js';

// A Sprite sleeps after its idle timeout, 30 s by default (https://docs.fly.io/sprites/concepts/lifecycle).
const IDLE_SECONDS = 30;

// Docs (Sprites 2): an idle Sprite is suspended by default, "its processes are saved with their memory" and
// it carries on where it was. A Sprite that cannot suspend is warm-stopped instead (processes end), and a
// warm Sprite can later go cold (disk only). Sprites 1 docs: "RAM doesn't persist" on sleep.
// So any of these counts as asleep; the harness then sees whether the process survived.
const ASLEEP = ['suspended', 'warm', 'cold'];

function client(): SpritesClient {
  return new SpritesClient(need('BENCH_SPRITES_TOKEN'));
}

function isNotFound(e: unknown): boolean {
  return e instanceof APIError && e.statusCode === 404;
}

class SpriteSandbox implements Sandbox {
  readonly id: string;
  constructor(readonly sprite: Sprite) {
    this.id = sprite.name;
  }

  async exec(command: string, opts?: { timeoutMs?: number }) {
    // sprite.exec() splits the string on spaces, so pass argv. -l like the API's own command mode
    // (/bin/sh -lc), so the base image's login PATH applies.
    try {
      const r = await this.sprite.execFile('sh', ['-lc', command], { timeout: opts?.timeoutMs });
      return { stdout: String(r.stdout), stderr: String(r.stderr), exitCode: r.exitCode };
    } catch (e) {
      if (e instanceof ExecError) return { stdout: String(e.stdout), stderr: String(e.stderr), exitCode: e.exitCode };
      throw e;
    }
  }

  async destroy() {
    try {
      await this.sprite.delete();
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
}

const provider: Provider = {
  slug: 'fly-sprites',
  name: 'Fly.io Sprites',
  sdkPackage: '@fly/sprites',
  env: ['BENCH_SPRITES_TOKEN'],
  config: 'Sprites base image (Ubuntu with Node.js and git), default size (8 vCPU and 8 GB RAM on Sprites 2), default region (Sprites 2 runs only in iad, Virginia).',

  async create() {
    // No lifetime or TTL option exists: a leaked Sprite sleeps (only storage is billed) until cleanup() deletes it.
    return new SpriteSandbox(await client().createSprite(benchName()));
  },

  // The SDK has no suspend or stop call (checkpoints save the disk only), so wait for the idle sleep.
  pause: {
    kind: 'auto-idle',
    async pause(sb) {
      const c = (sb as SpriteSandbox).sprite.client;
      const deadline = Date.now() + (IDLE_SECONDS + 120) * 1000;
      for (;;) {
        const { status } = await c.getSprite(sb.id);
        if (status && ASLEEP.includes(status)) return;
        if (Date.now() > deadline) throw new Error(`sprite ${sb.id} still ${status ?? 'unknown'} after ${IDLE_SECONDS + 120} s`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
    // The next exec wakes the Sprite.
    async resume(sb) {
      return sb;
    },
  },

  async cleanup() {
    const c = client();
    let n = 0;
    for (const s of await c.listAllSprites('bench-')) {
      if (!s.name.startsWith('bench-')) continue;
      try {
        await c.deleteSprite(s.name);
        n++;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    return n;
  },
};

export default provider;
