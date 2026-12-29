// Control: runs commands directly on the machine that runs the harness, with no sandbox. It shows the
// harness's own overhead and the runner's speed on the task. Pause is a no-op, so memory always survives.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult, Provider, Sandbox } from '../types.ts';

function run(cwd: string, command: string, timeoutMs = 600_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { cwd, env: { PATH: process.env.PATH, HOME: cwd }, timeout: timeoutMs });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ stdout, stderr, exitCode: code ?? -1 }));
  });
}

const local: Provider = {
  slug: 'local',
  name: 'Control (runner, no sandbox)',
  sdkPackage: 'node:child_process',
  env: [],
  config: 'Commands run directly on the runner in a temporary folder; no sandbox.',
  async create(): Promise<Sandbox> {
    const dir = mkdtempSync(join(tmpdir(), 'bench-'));
    return {
      id: dir,
      exec: (command, opts) => run(dir, command.replaceAll('/tmp/bench-express', join(dir, 'express')), opts?.timeoutMs),
      async destroy() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  },
  pause: { kind: 'explicit', async pause() {}, async resume(sb) { return sb; } },
};
export default local;
