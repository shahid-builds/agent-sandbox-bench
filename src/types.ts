// The contract every provider adapter implements. The runner in src/bench.ts only talks to these types,
// so every provider is measured by the same code path.

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface Sandbox {
  /** Provider's own sandbox ID, for logs and cleanup. */
  readonly id: string;
  /** Run one shell command line (passed to `sh -c` or the provider's shell) and wait for it to finish. */
  exec(command: string, opts?: { timeoutMs?: number }): Promise<ExecResult>;
  /** Delete the sandbox and free its quota. Must not throw when it is already gone. */
  destroy(): Promise<void>;
}

export interface PauseSupport {
  /**
   * explicit: the SDK has a pause call. auto-idle: the provider pauses an idle sandbox on its own and
   * pause() waits until the provider reports it paused (or the documented idle time has passed).
   */
  kind: 'explicit' | 'auto-idle';
  /** Pause the sandbox. Resolve once the provider reports it paused (or the pause call returned). */
  pause(sb: Sandbox): Promise<void>;
  /**
   * Resume the sandbox and return a handle that can exec. Resolve as soon as the SDK says it is resumed;
   * the runner then times the first command on the returned handle.
   */
  resume(sb: Sandbox): Promise<Sandbox>;
}

export interface Provider {
  /** Same slug as on aisandboxhunt.com, for example "e2b", "daytona-v2", "vercel-sandbox". */
  slug: string;
  name: string;
  /** npm package that does the work; the runner records its installed version. */
  sdkPackage: string;
  /** Environment variables the adapter needs (BENCH_* names). The runner skips the provider when one is missing. */
  env: string[];
  /** What the adapter asks for, in plain words: image or template, size, region. Published with the results. */
  config: string;
  /**
   * Shortest time between two creates, for providers whose free tier limits how many sandboxes may be
   * created per hour. The runner waits before a create that would come too soon; waiting is not timed.
   */
  minCreateIntervalMs?: number;
  /**
   * For free tiers that cap new sandboxes per day: the runner creates at most this many in one run (cold
   * starts first, with no warm-up), then skips the provider's remaining tests and records why.
   */
  createsPerDay?: number;
  /**
   * For free tiers with a fixed compute allowance: true when an error says the allowance is used up. The
   * runner then stops testing the provider and records the error as the reason; that test is not a failure.
   */
  allowanceExhausted?(error: unknown): boolean;
  /**
   * Shell command run before the task when the image lacks git or Node.js (for example an apt-get
   * install). Timed separately as setup_ms and not counted in task_ms.
   */
  taskSetup?: string;
  /** Create one sandbox and return when the SDK hands back a usable handle. */
  create(): Promise<Sandbox>;
  /** Set only when the provider can pause a running sandbox and resume it later. */
  pause?: PauseSupport;
  /**
   * Optional: delete leftover sandboxes this harness created (tagged or named "bench-"), so a crashed
   * run does not hold free-tier quota. Called once before and once after a run.
   */
  cleanup?(): Promise<number>;
}

/** Read a required environment variable; adapters call this inside create(), never at import time. */
export function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

/** A short unique name for sandboxes this harness creates. */
export function benchName(): string {
  return `bench-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
