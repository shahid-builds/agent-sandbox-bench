// Turns a results folder (runs.csv plus meta-*.json) into summary.json and summary.md.
//   node --import tsx src/summarize.ts results/2026-12-30

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dist } from './stats.ts';

export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(cell), (cell = '');
    else if (ch === '\n') row.push(cell), rows.push(row), (row = []), (cell = '');
    else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

export function summarize(dir: string) {
  const rows = parseCsv(readFileSync(join(dir, 'runs.csv'), 'utf8'));
  const metas = readdirSync(dir)
    .filter((f) => /^meta-.*\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const info: Record<string, any> = {};
  const probes: Record<string, any> = {};
  for (const m of metas) Object.assign(info, m.providers), Object.assign(probes, m.probes);

  const num = (r: Record<string, string>, k: string) => Number(r[k]);
  const providers: Record<string, any> = {};
  for (const slug of [...new Set(rows.map((r) => r.provider))].sort()) {
    const mine = rows.filter((r) => r.provider === slug);
    const of = (test: string) => mine.filter((r) => r.test === test);
    const ok = (rs: Record<string, string>[]) => rs.filter((r) => r.ok === 'true');
    const errors = (rs: Record<string, string>[]) => [...new Set(rs.filter((r) => r.ok !== 'true').map((r) => r.error))].slice(0, 5);

    const cold = of('cold_start');
    const pause = of('pause_resume');
    const task = of('task');
    providers[slug] = {
      ...info[slug],
      probe: probes[slug] ?? null,
      cold_start: cold.length
        ? { runs: cold.length, failed: cold.length - ok(cold).length, first_output_ms: dist(ok(cold).map((r) => num(r, 'first_output_ms'))), create_ms: dist(ok(cold).map((r) => num(r, 'create_ms'))), errors: errors(cold) }
        : null,
      pause_resume: pause.length
        ? {
            kind: pause[0].pause_kind,
            runs: pause.length,
            failed: pause.length - ok(pause).length,
            pause_ms: dist(ok(pause).map((r) => num(r, 'pause_ms'))),
            resume_ms: dist(ok(pause).map((r) => num(r, 'resume_ms'))),
            memory_kept: ok(pause).filter((r) => r.memory_kept === 'true').length,
            memory_tested: ok(pause).filter((r) => r.memory_kept !== '').length,
            same_boot: ok(pause).filter((r) => r.same_boot === 'true').length,
            disk_kept: ok(pause).filter((r) => r.disk_kept === 'true').length,
            errors: errors(pause),
          }
        : null,
      task: task.length
        ? {
            runs: task.length,
            failed: task.length - ok(task).length,
            task_ms: dist(ok(task).map((r) => num(r, 'task_ms'))),
            clone_ms: dist(ok(task).map((r) => num(r, 'clone_ms'))),
            setup_ms: dist(ok(task).filter((r) => r.setup_ms !== '').map((r) => num(r, 'setup_ms'))),
            install_ms: dist(ok(task).map((r) => num(r, 'install_ms'))),
            test_ms: dist(ok(task).map((r) => num(r, 'test_ms'))),
            tests_passed: Number(ok(task)[0]?.tests_passed) || null,
            errors: errors(task),
          }
        : null,
    };
  }

  const first = metas.map((m) => m.started_utc).sort()[0] ?? null;
  const last = metas.map((m) => m.finished_utc).filter(Boolean).sort().at(-1) ?? null;
  const summary = {
    started_utc: first,
    finished_utc: last,
    runs: metas.map((m) => ({ run_id: m.run_id, runner: m.runner, harness_commit: m.harness_commit, options: m.options, skipped: m.skipped })),
    workload: metas[0]?.workload ?? null,
    providers,
  };
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

  const s = (x: number | null | undefined) => (x == null ? '–' : x >= 10_000 ? `${(x / 1000).toFixed(1)} s` : `${x} ms`);
  const lines = [
    `# Results ${dir}`,
    '',
    `Runs: ${summary.runs.map((r) => `${r.run_id} from ${[r.runner?.location?.city, r.runner?.location?.region, r.runner?.location?.country].filter(Boolean).join(', ')} (${r.runner?.location?.network ?? '?'})`).join('; ')}`,
    '',
    '| Provider | SDK | Cold start median | p90 | ok / runs | Pause | Resume to first output | Memory kept | Task median | ok / runs |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...Object.entries(providers)
      .sort(([, a], [, b]) => (a.cold_start?.first_output_ms.median ?? 1e12) - (b.cold_start?.first_output_ms.median ?? 1e12))
      .map(([slug, p]) => {
        const c = p.cold_start, pr = p.pause_resume, t = p.task;
        const notTested = summary.runs.some((r: any) => r.skipped?.[slug]);
        return `| ${p.name ?? slug} | ${p.sdk ?? ''} ${p.sdk_version ?? ''} | ${s(c?.first_output_ms.median)} | ${s(c?.first_output_ms.p90)} | ${c ? `${c.runs - c.failed}/${c.runs}` : '–'} | ${pr ? s(pr.pause_ms.median) : notTested ? 'not tested' : 'not offered'} | ${pr ? s(pr.resume_ms.median) : '–'} | ${pr ? (pr.memory_tested ? `${pr.memory_kept}/${pr.memory_tested}` : 'not testable') : '–'} | ${s(t?.task_ms.median)} | ${t ? `${t.runs - t.failed}/${t.runs}` : '–'} |`;
      }),
    '',
    ...summary.runs.flatMap((r: any) => Object.entries(r.skipped ?? {}).map(([slug, why]) => `- ${slug}: ${why}`)),
    '',
  ];
  writeFileSync(join(dir, 'summary.md'), lines.join('\n'));
  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) summarize(process.argv[2]);
