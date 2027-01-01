// The benchmark runner. Every provider goes through the same code path below; adapters in src/providers only
// translate create / exec / pause / resume / destroy into each vendor's SDK.
//
//   node --import tsx src/bench.ts --providers e2b,modal --cold 30 --pause 10 --task 5
//
// Rounds are interleaved: in each round every selected provider runs once, in a random order, so all
// providers are measured over the same stretch of time and network conditions.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Provider, Sandbox } from './types.ts';
import { summarize } from './summarize.ts';

export const ALL = [
  'e2b',
  'daytona-v2',
  'modal',
  'vercel-sandbox',
  'blaxel',
  'fly-sprites',
  'tensorlake',
  'freestyle',
  'upstash-box',
  'codesandbox',
  'pc-place',
  'lumicloud',
  'archil',
  'miosa',
  'uno',
  'isorun',
  'langsmith-sandboxes',
  // 'createos' is left out of the default run: its free tier allows 10 new sandboxes a day, fewer than 30 cold starts.
];

// ---------- the fixed workload ----------

export const COLD_COMMAND = 'echo ready';
// Started before a pause; the distinctive argument lets us find exactly this process after resume.
const SLEEPER = 'sleep 86399';
export const TASK = {
  repo: 'https://github.com/expressjs/express.git',
  ref: 'v5.1.0',
  dir: '/tmp/bench-express',
};
const PROBE = [
  'echo "vcpu=$(nproc 2>/dev/null)"',
  `echo "mem_mib=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null)"`,
  'echo "arch=$(uname -m)"',
  'echo "os=$( (. /etc/os-release 2>/dev/null && echo $PRETTY_NAME) | tr , " ")"',
  'echo "git=$(git --version 2>/dev/null | cut -d" " -f3)"',
  'echo "node=$(node --version 2>/dev/null)"',
].join('; ');

// ---------- options ----------

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const opts = {
  providers: (arg('providers', 'all') === 'all' ? ALL : arg('providers', '').split(',')).filter(Boolean),
  cold: Number(arg('cold', '30')),
  pause: Number(arg('pause', '10')),
  task: Number(arg('task', '5')),
  pausedSeconds: Number(arg('paused-seconds', '10')),
  seed: Number(arg('seed', String(Date.now() % 1e9))),
  out: arg('out', join('results', new Date().toISOString().slice(0, 10))),
};

// ---------- helpers ----------

let rngState = opts.seed;
function rand(): number {
  // mulberry32, so a run's provider order can be reproduced from its seed
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Timeout extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number, what: string, onLate?: (v: T) => void): Promise<T> {
  let timer: NodeJS.Timeout;
  let timedOut = false;
  p.then((v) => timedOut && onLate?.(v)).catch(() => {});
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      timer = setTimeout(() => {
        timedOut = true;
        rej(new Timeout(`${what} timed out after ${ms / 1000} s`));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Never let a credential reach the CSV or the log, even inside an SDK error message.
const SECRETS = Object.entries(process.env)
  .filter(([k, v]) => k.startsWith('BENCH_') && v && v.length >= 6)
  .map(([, v]) => v!);
function clean(e: unknown): string {
  let s = e instanceof Error ? `${e.name === 'Error' ? '' : e.name + ': '}${e.message}` : String(e);
  for (const v of SECRETS) s = s.split(v).join('***');
  return s.replace(/\s+/g, ' ').slice(0, 300);
}

const ms = (a: number, b: number) => Math.round(b - a);

// Every create goes through here, so a provider's free-tier creation limit is respected without timing the wait.
const lastCreate = new Map<string, number>();
const created = new Map<string, number>();
const capped = (p: Provider) => p.createsPerDay != null && (created.get(p.slug) ?? 0) >= p.createsPerDay;
// Providers whose free compute allowance ran out, with the number of sandboxes created before and the error.
const exhausted = new Map<string, { after: number; error: string }>();
function outOfAllowance(p: Provider, e: unknown): boolean {
  if (!p.allowanceExhausted?.(e)) return false;
  if (!exhausted.has(p.slug)) exhausted.set(p.slug, { after: (created.get(p.slug) ?? 1) - 1, error: clean(e) });
  log(`${p.slug}: free allowance used up, stopping: ${clean(e)}`);
  return true;
}
// Called before a test starts its clock, so the wait for a provider's creation limit is never timed.
async function throttle(p: Provider) {
  const wait = (lastCreate.get(p.slug) ?? -Infinity) + (p.minCreateIntervalMs ?? 0) - Date.now();
  if (wait > 0) await sleep(wait);
}
async function create(p: Provider): Promise<Sandbox> {
  created.set(p.slug, (created.get(p.slug) ?? 0) + 1);
  lastCreate.set(p.slug, Date.now());
  return withTimeout(p.create(), 300_000, 'create', (late) => void late.destroy().catch(() => {}));
}

async function destroyQuietly(sb: Sandbox | undefined): Promise<number | null> {
  if (!sb) return null;
  const t = performance.now();
  try {
    await withTimeout(sb.destroy(), 120_000, 'destroy');
    return ms(t, performance.now());
  } catch (e) {
    log(`  destroy failed for ${sb.id}: ${clean(e)}`);
    return null;
  }
}

function log(s: string) {
  console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
}

// ---------- CSV ----------

export const COLUMNS = [
  'run_id', 'started_utc', 'provider', 'test', 'round', 'ok',
  'create_ms', 'first_output_ms', 'destroy_ms',
  'pause_kind', 'pause_ms', 'resume_ms', 'memory_kept', 'disk_kept', 'same_boot',
  'setup_ms', 'clone_ms', 'install_ms', 'test_ms', 'task_ms', 'tests_passed',
  'error',
] as const;
type Row = Partial<Record<(typeof COLUMNS)[number], string | number | boolean | null>>;

const runId = process.env.GITHUB_RUN_ID ? `gh-${process.env.GITHUB_RUN_ID}` : `local-${Date.now().toString(36)}`;
mkdirSync(opts.out, { recursive: true });
const csvPath = join(opts.out, 'runs.csv');
if (!existsSync(csvPath)) writeFileSync(csvPath, COLUMNS.join(',') + '\n');

function csvCell(v: unknown): string {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function write(row: Row) {
  const full: Row = { run_id: runId, ...row };
  appendFileSync(csvPath, COLUMNS.map((c) => csvCell(full[c])).join(',') + '\n');
}

// ---------- the three tests ----------

const probes: Record<string, Record<string, string>> = {};

async function coldStart(p: Provider, round: number) {
  await throttle(p);
  const started = new Date().toISOString();
  let sb: Sandbox | undefined;
  const t0 = performance.now();
  try {
    sb = await create(p);
    const t1 = performance.now();
    const r = await withTimeout(sb.exec(COLD_COMMAND, { timeoutMs: 60_000 }), 90_000, 'first command');
    const t2 = performance.now();
    if (r.exitCode !== 0 || !r.stdout.includes('ready')) throw new Error(`first command returned exit ${r.exitCode}: ${r.stdout.slice(0, 80)} ${r.stderr.slice(0, 80)}`);
    if (!probes[p.slug]) {
      const pr = await sb.exec(PROBE, { timeoutMs: 30_000 }).catch(() => null);
      if (pr) probes[p.slug] = Object.fromEntries(pr.stdout.trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
    }
    const d = await destroyQuietly(sb);
    write({ started_utc: started, provider: p.slug, test: 'cold_start', round, ok: true, create_ms: ms(t0, t1), first_output_ms: ms(t0, t2), destroy_ms: d });
    log(`${p.slug} cold #${round}: ${ms(t0, t2)} ms (create ${ms(t0, t1)} ms)`);
  } catch (e) {
    await destroyQuietly(sb);
    if (outOfAllowance(p, e)) return;
    write({ started_utc: started, provider: p.slug, test: 'cold_start', round, ok: false, error: clean(e) });
    log(`${p.slug} cold #${round}: FAILED ${clean(e)}`);
  }
}

async function pauseResume(p: Provider, round: number) {
  const ps = p.pause!;
  await throttle(p);
  const started = new Date().toISOString();
  let sb: Sandbox | undefined;
  try {
    sb = await create(p);
    const setup = await sb.exec(
      `nohup ${SLEEPER} >/dev/null 2>&1 & echo "pid=$!"; echo "boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"; echo disk-ok > "\${HOME:-/root}/bench-disk.txt" && echo wrote`,
      { timeoutMs: 60_000 },
    );
    const pid = /pid=(\d+)/.exec(setup.stdout)?.[1];
    if (!pid || !setup.stdout.includes('wrote')) throw new Error(`setup failed: ${setup.stdout.slice(0, 80)} ${setup.stderr.slice(0, 120)}`);
    const boot = /boot=(\S+)/.exec(setup.stdout)?.[1] ?? null;
    await sleep(3_000);
    // Control: some providers end every process when a command finishes. If the process is already gone before
    // the pause, the memory check after resume says nothing, so it is recorded as not tested, not as lost.
    const before = await sb.exec(`[ -d /proc/${pid} ] && echo alive || echo gone`, { timeoutMs: 60_000 });
    const testable = before.stdout.includes('alive');
    const t0 = performance.now();
    await withTimeout(ps.pause(sb), 300_000, 'pause');
    const t1 = performance.now();
    await sleep(opts.pausedSeconds * 1000);
    const t2 = performance.now();
    const sb2 = await withTimeout(ps.resume(sb), 180_000, 'resume');
    sb = sb2;
    const r = await withTimeout(
      sb2.exec(
        `if grep -q 86399 /proc/${pid}/cmdline 2>/dev/null; then echo mem=alive; else echo mem=gone; fi; echo "boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"; cat "\${HOME:-/root}/bench-disk.txt" 2>/dev/null || echo nodisk`,
        { timeoutMs: 60_000 },
      ),
      90_000,
      'first command after resume',
    );
    const t3 = performance.now();
    if (!/mem=(alive|gone)/.test(r.stdout)) throw new Error(`check after resume returned exit ${r.exitCode}: ${r.stdout.slice(0, 80)} ${r.stderr.slice(0, 80)}`);
    const memory = testable ? r.stdout.includes('mem=alive') : null;
    const disk = r.stdout.includes('disk-ok');
    // Same kernel boot before and after: the sandbox was restored, not rebooted.
    const boot2 = /boot=(\S+)/.exec(r.stdout)?.[1] ?? null;
    const sameBoot = boot && boot2 ? boot === boot2 : null;
    const d = await destroyQuietly(sb);
    write({
      started_utc: started, provider: p.slug, test: 'pause_resume', round, ok: true, destroy_ms: d,
      pause_kind: ps.kind, pause_ms: ms(t0, t1), resume_ms: ms(t2, t3), memory_kept: memory, disk_kept: disk, same_boot: sameBoot,
    });
    log(`${p.slug} pause #${round}: pause ${ms(t0, t1)} ms, resume ${ms(t2, t3)} ms, memory ${memory == null ? 'not testable' : memory ? 'kept' : 'lost'}, disk ${disk ? 'kept' : 'lost'}, ${sameBoot == null ? 'boot unknown' : sameBoot ? 'same boot' : 'rebooted'}`);
  } catch (e) {
    await destroyQuietly(sb);
    if (outOfAllowance(p, e)) return;
    write({ started_utc: started, provider: p.slug, test: 'pause_resume', round, ok: false, pause_kind: ps.kind, error: clean(e) });
    log(`${p.slug} pause #${round}: FAILED ${clean(e)}`);
  }
}

async function task(p: Provider, round: number) {
  await throttle(p);
  const started = new Date().toISOString();
  let sb: Sandbox | undefined;
  try {
    const t0 = performance.now();
    sb = await create(p);
    const t1 = performance.now();
    const step = async (cmd: string, timeoutMs: number, what: string) => {
      const r = await withTimeout(sb!.exec(cmd, { timeoutMs }), timeoutMs + 30_000, what);
      if (r.exitCode !== 0) throw new Error(`${what} exit ${r.exitCode}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
      return r;
    };
    const s0 = performance.now();
    if (p.taskSetup) await step(p.taskSetup, 600_000, 'setup');
    const a = performance.now();
    await step(`rm -rf ${TASK.dir} && git clone --quiet --depth 1 --branch ${TASK.ref} ${TASK.repo} ${TASK.dir}`, 300_000, 'clone');
    const b = performance.now();
    await step(`cd ${TASK.dir} && npm install --no-audit --no-fund --loglevel=error`, 600_000, 'npm install');
    const c = performance.now();
    const t = await step(`cd ${TASK.dir} && npm test 2>&1 | tail -n 40`, 600_000, 'npm test');
    const d = performance.now();
    // `| tail` hides npm test's exit code, so the pass count decides: mocha prints "N passing" and "M failing".
    const passing = Number(/(\d+) passing/.exec(t.stdout)?.[1] ?? NaN);
    const failing = Number(/(\d+) failing/.exec(t.stdout)?.[1] ?? 0);
    if (!passing || failing) throw new Error(`npm test: ${passing || 0} passing, ${failing} failing`);
    const dd = await destroyQuietly(sb);
    write({
      started_utc: started, provider: p.slug, test: 'task', round, ok: true, create_ms: ms(t0, t1), destroy_ms: dd, setup_ms: p.taskSetup ? ms(s0, a) : null,
      clone_ms: ms(a, b), install_ms: ms(b, c), test_ms: ms(c, d), task_ms: ms(a, d), tests_passed: passing,
    });
    log(`${p.slug} task #${round}: ${ms(a, d)} ms (clone ${ms(a, b)}, install ${ms(b, c)}, test ${ms(c, d)}), ${passing} tests passed`);
  } catch (e) {
    await destroyQuietly(sb);
    if (outOfAllowance(p, e)) return;
    write({ started_utc: started, provider: p.slug, test: 'task', round, ok: false, error: clean(e) });
    log(`${p.slug} task #${round}: FAILED ${clean(e)}`);
  }
}

// ---------- run ----------

async function location() {
  try {
    const r = await fetch('https://ipinfo.io/json', { signal: AbortSignal.timeout(10_000) });
    const j = (await r.json()) as Record<string, string>;
    // The IP address itself is not recorded.
    return { city: j.city, region: j.region, country: j.country, network: j.org?.replace(/^AS\d+\s*/, '') };
  } catch {
    return null;
  }
}

function sdkVersion(pkg: string): string | null {
  try {
    const req = createRequire(import.meta.url);
    const dir = req.resolve(pkg).split(`/node_modules/${pkg}/`)[0];
    return JSON.parse(readFileSync(join(dir, 'node_modules', pkg, 'package.json'), 'utf8')).version;
  } catch {
    try {
      return JSON.parse(readFileSync(join('node_modules', pkg, 'package.json'), 'utf8')).version;
    } catch {
      return null;
    }
  }
}

async function main() {
  const providers: Provider[] = [];
  const skipped: Record<string, string> = {};
  for (const slug of opts.providers) {
    const p: Provider = (await import(`./providers/${slug}.ts`)).default;
    const missing = p.env.filter((v) => !process.env[v]);
    if (missing.length) skipped[slug] = `missing ${missing.join(', ')}`;
    else providers.push(p);
  }
  for (const [s, why] of Object.entries(skipped)) log(`skip ${s}: ${why}`);

  const meta = {
    run_id: runId,
    started_utc: new Date().toISOString(),
    finished_utc: null as string | null,
    runner: {
      location: await location(),
      github_runner: process.env.RUNNER_OS ? `${process.env.RUNNER_OS} ${process.env.RUNNER_ARCH} (${process.env.ImageOS ?? 'GitHub-hosted'} ${process.env.ImageVersion ?? ''})`.trim() : null,
      node: process.version,
      cpus: cpus().length,
      mem_gib: Math.round(totalmem() / 2 ** 30),
    },
    harness_commit: process.env.GITHUB_SHA ?? safe(() => execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()),
    options: { ...opts, out: undefined },
    workload: { cold_command: COLD_COMMAND, task: TASK, paused_seconds: opts.pausedSeconds },
    skipped,
    providers: Object.fromEntries(
      providers.map((p) => [p.slug, { name: p.name, sdk: p.sdkPackage, sdk_version: sdkVersion(p.sdkPackage), config: p.config, pause: p.pause?.kind ?? null }]),
    ),
    probes,
  };
  const metaPath = join(opts.out, `meta-${runId}.json`);
  const saveMeta = () => writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  saveMeta();
  log(`run ${runId}, seed ${opts.seed}, from ${JSON.stringify(meta.runner.location)}, providers: ${providers.map((p) => p.slug).join(', ')}`);

  const sweep = async () => {
    for (const p of providers) {
      if (!p.cleanup) continue;
      try {
        const n = await withTimeout(p.cleanup(), 120_000, 'cleanup');
        if (n) log(`${p.slug}: cleaned up ${n} leftover sandboxes`);
      } catch (e) {
        log(`${p.slug}: cleanup failed: ${clean(e)}`);
      }
    }
  };
  await sweep();

  // One untimed warm-up sandbox per provider first, so one-time work such as importing an image into the
  // provider's registry is not counted in round 1. Its row is kept with test "warmup" and left out of the summary.
  for (const p of providers.filter((p) => p.createsPerDay == null)) {
    await throttle(p);
    const t = performance.now();
    let sb: Sandbox | undefined;
    try {
      sb = await create(p);
      await withTimeout(sb.exec(COLD_COMMAND, { timeoutMs: 60_000 }), 90_000, 'first command');
      write({ started_utc: new Date().toISOString(), provider: p.slug, test: 'warmup', round: 0, ok: true, first_output_ms: ms(t, performance.now()) });
    } catch (e) {
      if (!outOfAllowance(p, e)) {
        write({ started_utc: new Date().toISOString(), provider: p.slug, test: 'warmup', round: 0, ok: false, error: clean(e) });
        log(`${p.slug} warm-up: FAILED ${clean(e)}`);
      }
    }
    await destroyQuietly(sb);
  }
  const open = (ps: Provider[]) => ps.filter((p) => !capped(p) && !exhausted.has(p.slug));
  for (let r = 1; r <= opts.cold; r++) for (const p of shuffle(open(providers))) await coldStart(p, r);
  saveMeta();
  for (let r = 1; r <= opts.pause; r++) for (const p of shuffle(open(providers.filter((p) => p.pause)))) await pauseResume(p, r);
  for (let r = 1; r <= opts.task; r++) for (const p of shuffle(open(providers))) await task(p, r);
  for (const p of providers.filter(capped)) {
    meta.skipped[p.slug] = `stopped after ${p.createsPerDay} sandboxes: the free tier allows ${p.createsPerDay} new sandboxes a day`;
    log(`${p.slug}: ${meta.skipped[p.slug]}`);
  }
  for (const [slug, x] of exhausted) {
    meta.skipped[slug] = `free allowance ran out after ${x.after} sandboxes (${x.error})`;
  }

  await sweep();
  meta.finished_utc = new Date().toISOString();
  saveMeta();
  summarize(opts.out);
  log(`done: ${csvPath}`);
  // Some SDKs keep connections open (gRPC, WebSocket); end the process once the results are written.
  process.exit(0);
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

main().catch((e) => {
  console.error(clean(e));
  process.exit(1);
});
