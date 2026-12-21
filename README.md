# Night Janitor

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=rish7mish_night-janitor&metric=alert_status)](https://sonarcloud.io/project/overview?id=rish7mish_night-janitor)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Night Janitor - an overnight agent that fixes safe SonarQube issues and opens draft PRs, built with Tirion and Omega.**

## Night 1 results

![Night 1 replay](docs/replay.gif)

Night 1 replayed with `npm run watch` (main + test phases, 5 h 13 min in about 40 s). Full night including the reserve phase: 6 h 44 min, 487 fixed.

Night 1 ran commit `9865a2d`; tag `night1-verified` adds only the reworded morning report (Reporter wording, no fixer changes).

- **Duration:** 6 h 44 min unattended (18:37-01:21 IST), one process, 0 crashes.
- **Fixed:** 487 issues (main 108 / test 357 / reserve 22).
- **Verified:** 113 files passed the SonarQube PR gate; 114 PRs ready, 0 needing a human.
- **Cost:** $1.73 total.
- **Stopped at** the 150-PR safety cap.
- **Declined by safety guards:** 335 changes (51 assert/fail, 282 comment-only, 1 line window, 1 NOT_PRESENT contradiction).

Morning report: https://github.com/rish7mish/joda-time/issues/125 - run log: `runs/2026-12-20-night.jsonl`.

## What it does

Every night it works through safe SonarQube issues in the fork `rish7mish/joda-time` (Java 8, Maven).
It fixes them with Tirion headless, proves each fix, and opens draft PRs **on the fork only**.
It never merges and never touches upstream.

See the bot's work: https://github.com/rish7mish/joda-time/pulls - run logs in `runs/`.

## How it works

```
 SonarQube      +-------+    +-------+    +----------+    +----------+
 Cloud API  --> | Scout | -> | Fixer | -> | Verifier | -> | Reporter |
                +-------+    +-------+    +----------+    +----------+
                classify     tirion +      push, draft     runs/ report
                SAFE/RISKY/  guards +      PR, Sonar gate  + GitHub issue
                NEVER        mvn test
```

Run as an Omega workflow with one `fix_` and one `verify_` step per file, with checkpoints and resume.

- **Scout**: pulls issues from the SonarQube API and classifies them SAFE / RISKY / NEVER.
- **Fixer**: one issue at a time with `tirion --prompt`, then the diff guard, then `mvn test` (offline), one
  commit per issue. Models come from `FIXER_TIRION_MODEL` / `FIXER_TIRION_RETRY_MODEL`; this project runs
  `claude-haiku-5-5` first and `claude-sonnet-5-5` on retry.
- **Verifier**: push, draft PR, wait for the SonarQube PR analysis of exactly that commit SHA, read the gate.
  If SonarQube flags new issues it runs a follow-up loop (max 2 rounds).
- **Reporter**: the morning report in `runs/` plus a GitHub issue.
- **Phases**: main code -> test code -> reserve (comment-only "document empty blocks") until the 06:30 window
  closes. A supervisor auto-restarts on crash and Omega resumes from the checkpoint.

## How the tools work together

SonarQube Cloud finds the issues -> Omega runs the night as a durable per-file workflow (checkpoint, resume)
-> Tirion makes each fix headless -> SonarQube judges every PR, and its new findings flow back into the Fixer
through the follow-up loop.

## Safety rails

- Fork-only: every GitHub target goes through `assertForkOnly`; it never merges
- Diff guard: line window (+/-6 of the issue line), size cap (10 changed lines), no removing assert/fail in tests,
  comment-only for reserve
- Test-count guard
- Stale-SHA guard (the gate is read for the exact commit pushed)
- `STOP` file halts the run
- Cost cap (default 15 USD) and PR cap (default 150 per night)
- Work window (no new unit after 06:30)
- Infra circuit breaker
- No gate weakening or issue suppression

## Proven before the real night

From the logs in `runs/`:

- The follow-up loop fixed SonarQube's feedback on PR #6 in 2 rounds.
- Kill test: the child process was killed mid-run (exit code 4294967295), the supervisor restarted it and Omega
  resumed from superstep 4.
- The diff guard refused fixes that would delete commented-out `assert` / `fail(` lines in test files.
- Reserve PR #12 added one explanatory comment.
- The smoke test caught a real bug (the follow-up wiped the queue), fixed in `c23e977`.

## SonarQube on this repo too

S2871, S4036, S8786 and S7737 were flagged on this repo and fixed: S2871 in `06573d3`; S4036, S8786 and S7737 in
`dc2d46b`. The quality gate is green.

## Built with Tirion

Tirion was the main tool used to build this repo, and it is also the fixer at runtime.

Tirion also talks to SonarQube Cloud through the SonarQube MCP server (quality gate and issue queries during development).

## Run it

Prerequisites: Node 20+, a JDK that builds joda-time (it targets Java 8), Maven, `gh` (GitHub CLI), `tirion`.

```powershell
npm install
copy .env.example .env                        # set SONAR_TOKEN, TARGET_REPO_PATH (never commit .env)
npm run night:supervised                      # night run with auto-restart (recommended)
npm run night                                 # same run, no supervisor
npm run reset-state                           # clear state for a fresh run
npm run watch                                 # live view of the running night
npm run watch -- --replay runs/2026-12-20-night.jsonl --phases main,test --speed 1200   # replay a past night
npm run report -- --date 2026-12-19           # rebuild a morning report (--no-issue, --no-intro)
```

Options for `night` / `night:supervised`:

- `--label <name>`: log to `runs/<date>-<name>.jsonl`; only `night` feeds the report, other labels (e.g.
  `rehearsal`) never touch GitHub issues
- `--phases main,test,reserve`: run only these phases (default: all, in order)

Create a `STOP` file in the repo root to halt the run.

## Tools used

- Tirion (SonarSource): the fixer and main build tool
- Omega (Future AGI): agent workflow runtime
- SonarQube Cloud: issue source and quality gate
- GitHub CLI: pushes and draft PRs
- Claude Code: supporting tool (initial spike, pre-publish review, debugging)

## How we use Omega

- **Per-file steps:** the night is a graph of `fix_<slug>` / `verify_<slug>` tool steps, built from a frozen `plan.json`.
- **Checkpoints and resume:** Omega checkpoints after every superstep. After a crash the supervisor restarts the night and it resumes from the checkpoint.
- **Durable tool journal:** a per-phase `FileOmegaDurableTaskJournalStore` under `state/`. Its keys include the superstep and attempt, and the steps are marked idempotent. A resume replays finished steps and never re-runs them. The `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` warning is gone.
- **SonarQube follow-up as Omega routing:** when SonarQube reports new fixable issues, `verify_X` returns an `omegaCommand` with `goto` `fix_X`, on a bounded loop edge (`maxPasses` 3).
- **Dynamic `maxSupersteps`:** sized from the number of units plus follow-up headroom.
- **Evidence:** `runs/2026-12-21-rehearsal.jsonl` (kill -> `RESUME from superstep=6`).

## Known limitations

- The reserve (comment-only) phase is mostly declined: joda writes empty blocks on one line (`{}`), which can't get a comment without changing the line.
- The follow-up loop as Omega routing is covered by tests; follow-ups are rare: 1 of 113 PRs on Night 1 (PR #70, 2 extra fixes in 1 round).
- 114 PRs a night is a lot to review, so `MAX_PRS_PER_NIGHT` is configurable.

## License

MIT
