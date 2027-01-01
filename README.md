# agent-sandbox-bench

An open, repeatable benchmark of hosted sandboxes for AI agents. It measures what an agent feels: how long until the first command answers, how fast a paused sandbox comes back and whether its memory survived, and how long a small real coding task takes. Every provider runs through the same code, from one machine in one session, on its free tier.

Results are published with each run under [`results/`](results), with the raw CSV of every run, and on [aisandboxhunt.com/benchmarks](https://aisandboxhunt.com/benchmarks). The code is MIT; the results are [CC BY 4.0](results/LICENSE).

## What it measures

| Test | Start of the clock | End of the clock | Runs |
| --- | --- | --- | --- |
| Cold start | Just before the SDK's create call | When the output of `echo ready` arrives back | 30 per provider |
| Pause | Just before the pause call | When the provider reports the sandbox paused | 10 |
| Resume | Just before the resume call (after 10 s paused) | When the output of the first command after resume arrives | 10 |
| Memory kept | A background `sleep` started before the pause is still running after resume. It is checked again just before the pause; if it is already gone (some providers end every process when a command finishes), memory counts as not testable, not as lost | | 10 |
| Same boot | The kernel's boot ID is the same before the pause and after resume, so the sandbox was restored rather than rebooted | | 10 |
| Task | Just before `git clone` | When `npm test` finishes | 5 |

The task clones [expressjs/express](https://github.com/expressjs/express) at tag `v5.1.0` (depth 1), runs `npm install`, then `npm test` (1,234 tests). A run counts only when every test passes. Clone, install and test are timed separately as well; the sandbox's own start is not part of the task time.

- One sandbox at a time. Each sandbox is created for one measurement and deleted after it, so no run reuses a warm sandbox.
- Rounds are interleaved: in each round every provider runs once, in a random order (the seed is saved), so all providers share the same hours and network conditions.
- Each provider uses its default image or template unless it lacks git and Node.js, and the default size unless its create call accepts a size directly. The image, size and region of each provider are in [`src/providers`](src/providers) and in each run's `meta-*.json`, together with the vCPU count, memory and OS the sandbox reported.
- A provider whose free tier caps new sandboxes per day (`createsPerDay` in its adapter) gets only that many creates per run, all used for cold starts and with no warm-up; its other tests are recorded as skipped. CreateOS (10 a day) is left out of the default run for that reason.
- A provider whose free tier is a fixed amount of compute (`allowanceExhausted` in its adapter, for example Archil's 1 vCPU-hour a month) is stopped when the provider says the allowance is used up. Tests it finished are kept, the test that hit the limit is not counted as a failure, and the summary records the provider's error as the reason.
- Failed runs are kept in the CSV with their error and left out of the timings. Medians and p90 use only successful runs; p90 is the nearest-rank value.
- Credentials and the runner's IP address are never written to the results.

## Run it yourself

Requirements: Node.js 24 or newer, and an account with each provider you want to test.

```sh
npm ci
export BENCH_E2B_API_KEY=...          # set only the providers you test; the others are skipped
node --import tsx src/bench.ts --providers e2b,modal --cold 30 --pause 10 --task 5
```

Without credentials, `--providers local` runs the control: the same tests directly on your machine with no sandbox.

On GitHub: fork this repo, add the `BENCH_*` secrets you have under Settings → Secrets and variables → Actions, and run the **bench** workflow from the Actions tab. It runs every test on one GitHub-hosted runner and uploads the results folder as an artifact.

| Provider | Slug | Environment variables |
| --- | --- | --- |
| Archil | `archil` | `BENCH_ARCHIL_API_KEY` |
| Blaxel | `blaxel` | `BENCH_BLAXEL_API_KEY`, `BENCH_BLAXEL_WORKSPACE` |
| CodeSandbox | `codesandbox` | `BENCH_CSB_API_KEY` |
| CreateOS Sandbox | `createos` | `BENCH_CREATEOS_API_KEY` |
| Daytona v2 | `daytona-v2` | `BENCH_DAYTONA_API_KEY` |
| E2B | `e2b` | `BENCH_E2B_API_KEY` |
| Fly.io Sprites | `fly-sprites` | `BENCH_SPRITES_TOKEN` |
| Freestyle | `freestyle` | `BENCH_FREESTYLE_API_KEY` |
| Isorun | `isorun` | `BENCH_ISORUN_API_KEY` |
| LangSmith Sandboxes | `langsmith-sandboxes` | `BENCH_LANGSMITH_API_KEY` |
| LumiCage (formerly LumiCloud) | `lumicloud` | `BENCH_LUMICLOUD_API_KEY` |
| MIOSA | `miosa` | `BENCH_MIOSA_API_KEY` |
| Modal Sandboxes | `modal` | `BENCH_MODAL_TOKEN_ID`, `BENCH_MODAL_TOKEN_SECRET` |
| PC Place | `pc-place` | `BENCH_PCPLACE_API_KEY` |
| Tensorlake Sandboxes | `tensorlake` | `BENCH_TENSORLAKE_API_KEY` |
| Uno | `uno` | `BENCH_UNO_API_KEY` |
| Upstash Box | `upstash-box` | `BENCH_UPSTASH_BOX_API_KEY` |
| Vercel Sandbox | `vercel-sandbox` | `BENCH_VERCEL_TOKEN`, `BENCH_VERCEL_TEAM_ID`, `BENCH_VERCEL_PROJECT_ID` |

## Results format

Each run appends rows to `results/<date>/runs.csv` and writes `meta-<run>.json` (runner location, Node.js version, harness commit, SDK versions, sandbox probes). `src/summarize.ts` turns a folder into `summary.json` and `summary.md`.

`runs.csv` columns: `run_id, started_utc, provider, test, round, ok, create_ms, first_output_ms, destroy_ms, pause_kind, pause_ms, resume_ms, memory_kept, disk_kept, same_boot, setup_ms, clone_ms, install_ms, test_ms, task_ms, tests_passed, error`.

## Limits

- One region and one network per run. Latency to each provider's API depends on where the runner is; the runner's city and network are in `meta-*.json`.
- Free tiers can be slower or smaller than paid plans, and some cap the size (for example 1 vCPU). The reported size is in the results, so compare task times with that in mind.
- Sequential single starts, not bursts. Starting 100 sandboxes at once is a different test.
- Providers change fast. Every result carries its date and SDK version; rerun before you rely on an old number.

Run by [AI Sandbox Hunt](https://aisandboxhunt.com). No provider paid for, reviewed or sponsored this benchmark, and none supplied credits for it; it runs on the free tier every new account gets.

## Runs

| Date | Where | Providers | Results |
| --- | --- | --- | --- |
| 2026-12-30 | One cloud machine (2 vCPU, 4 GiB) in The Dalles, Oregon, US, Google Cloud network | E2B, Freestyle, MIOSA, LumiCage, Fly.io Sprites, PC Place (cold start only) | [summary](results/2026-12-30/summary.md), [raw CSV](results/2026-12-30/runs.csv) |
