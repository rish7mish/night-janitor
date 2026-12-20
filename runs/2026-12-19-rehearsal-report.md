# Night Janitor morning report - 2026-12-19

Good morning! Night Janitor ran unattended for 1 h 9 min on the night of 2026-12-19, fixed 14 issues, and left 6 pull requests ready for review. The night was not clean: 55 fixes were refused, 109 issues were skipped, the run stopped early, 1 pull request needs your attention, and the agent crashed 1 time and was resumed, leaving 166 problems in total. Tests failing after a retry caused 54 of the refusals, and the whole night cost $1.98.

## Headline numbers

| | |
|---|---|
| Night (noon to noon UTC) | 2026-12-19 |
| First / last logged event | 2026-12-20 06:21 UTC / 2026-12-20 07:30 UTC |
| Unattended duration | 1 h 9 min |
| Issues fixed | 14 |
| Issues refused | 55 |
| Already resolved | 0 |
| Skipped (still pending in the queue) | 109 |
| Fixed by phase (main / test) | 14 / 0 |
| PRs ready for review | 6 |
| PRs that need you | 1 |
| Omega resumes / crashes | 1 / 1 |
| Window closed | no |
| Fixer cost | $1.98 |

## Needs you

### Draft PRs that need a look (1)
- [#6](https://github.com/rish7mish/joda-time/pull/6) `src/main/java/org/joda/time/DurationField.java` - quality gate OK, 1 new issue(s)

### Ready for review (6)
- [#2](https://github.com/rish7mish/joda-time/pull/2) `src/main/java/org/joda/time/DateMidnight.java`
- [#3](https://github.com/rish7mish/joda-time/pull/3) `src/main/java/org/joda/time/DateTime.java`
- [#4](https://github.com/rish7mish/joda-time/pull/4) `src/main/java/org/joda/time/DateTimeUtils.java`
- [#5](https://github.com/rish7mish/joda-time/pull/5) `src/main/java/org/joda/time/DateTimeZone.java`
- [#7](https://github.com/rish7mish/joda-time/pull/7) `src/main/java/org/joda/time/Interval.java`
- [#8](https://github.com/rish7mish/joda-time/pull/8) `src/main/java/org/joda/time/LocalDate.java`

## What went wrong

Everything below comes from the logs; nothing is left out.

### Needs-you units (1)
- [#6](https://github.com/rish7mish/joda-time/pull/6) `src/main/java/org/joda/time/DurationField.java` - quality gate OK, 1 new issue(s)

### Refusals (55)
- 54 x tests failed after retry
- 1 x tirion said NOT_PRESENT but changed files

### Crashes and resumes (2)
- 2026-12-20 06:47:50 UTC: Omega crash: workflow failed: Workflow exceeded max supersteps: 64
- 2026-12-20 07:19:48 UTC: Omega resumed (RESUME from superstep=5, phase main)

### Timeouts (0)
None.

### Stopped early or skipped (46)
- 2026-12-20 07:28:45 UTC: Stopped early: stop-file
- 2026-12-20 07:29:57 UTC: Stopped early: stop-file
- 2026-12-20 07:29:57 UTC: Stopped early: stop-file
- 2026-12-20 07:29:58 UTC: Stopped early: stop-file
- 2026-12-20 07:29:59 UTC: Stopped early: stop-file
- 2026-12-20 07:30:00 UTC: Stopped early: stop-file
- 2026-12-20 07:30:01 UTC: Stopped early: stop-file
- 2026-12-20 07:30:02 UTC: Stopped early: stop-file
- 2026-12-20 07:30:02 UTC: Stopped early: stop-file
- 2026-12-20 07:30:03 UTC: Stopped early: stop-file
- 2026-12-20 07:30:04 UTC: Stopped early: stop-file
- 2026-12-20 07:30:04 UTC: Stopped early: stop-file
- 2026-12-20 07:30:05 UTC: Stopped early: stop-file
- 2026-12-20 07:30:06 UTC: Stopped early: stop-file
- 2026-12-20 07:30:07 UTC: Stopped early: stop-file
- 2026-12-20 07:30:07 UTC: Stopped early: stop-file
- 2026-12-20 07:30:08 UTC: Stopped early: stop-file
- 2026-12-20 07:30:09 UTC: Stopped early: stop-file
- 2026-12-20 07:30:09 UTC: Stopped early: stop-file
- 2026-12-20 07:30:10 UTC: Stopped early: stop-file
- 2026-12-20 07:30:11 UTC: Stopped early: stop-file
- 2026-12-20 07:30:12 UTC: Stopped early: stop-file
- 2026-12-20 07:30:12 UTC: Stopped early: stop-file
- 2026-12-20 07:30:13 UTC: Stopped early: stop-file
- 2026-12-20 07:30:14 UTC: Stopped early: stop-file
- 2026-12-20 07:30:15 UTC: Stopped early: stop-file
- 2026-12-20 07:30:15 UTC: Stopped early: stop-file
- 2026-12-20 07:30:16 UTC: Stopped early: stop-file
- 2026-12-20 07:30:17 UTC: Stopped early: stop-file
- 2026-12-20 07:30:18 UTC: Stopped early: stop-file
- 2026-12-20 07:30:18 UTC: Stopped early: stop-file
- 2026-12-20 07:30:19 UTC: Stopped early: stop-file
- 2026-12-20 07:30:20 UTC: Stopped early: stop-file
- 2026-12-20 07:30:20 UTC: Stopped early: stop-file
- 2026-12-20 07:30:21 UTC: Stopped early: stop-file
- 2026-12-20 07:30:22 UTC: Stopped early: stop-file
- 2026-12-20 07:30:23 UTC: Stopped early: stop-file
- 2026-12-20 07:30:23 UTC: Stopped early: stop-file
- 2026-12-20 07:30:24 UTC: Stopped early: stop-file
- 2026-12-20 07:30:25 UTC: Stopped early: stop-file
- 2026-12-20 07:30:25 UTC: Stopped early: stop-file
- 2026-12-20 07:30:26 UTC: Stopped early: stop-file
- 2026-12-20 07:30:27 UTC: Stopped early: stop-file
- 2026-12-20 07:30:28 UTC: Stopped early: stop-file
- 2026-12-20 07:30:29 UTC: Stopped early: stop-file
- 2026-12-20 07:30:29 UTC: Stopped early: stop file ./STOP present

## Per-rule table

| Rule | Phase | Fixed | Refused | Already resolved | Skipped |
|---|---|---:|---:|---:|---:|
| java:S1066 | main | 2 | 1 | 0 | 18 |
| java:S1125 | main | 8 | 36 | 0 | 49 |
| java:S125 | main | 3 | 3 | 0 | 15 |
| java:S1905 | main | 1 | 11 | 0 | 22 |
| java:S9439 | main | 0 | 4 | 0 | 5 |
| **Total** | | 14 | 55 | 0 | 109 |

_Skipped = issues still pending in `queue.json` when this report was generated._

## Timeline

- 2026-12-20 06:21:23 UTC: First logged event
- 2026-12-20 06:21:23 UTC: Phase start: main
- 2026-12-20 06:47:50 UTC: Omega crash (workflow failed)
- 2026-12-20 07:15:32 UTC: Phase start: main
- 2026-12-20 07:19:48 UTC: Phase start: main
- 2026-12-20 07:19:48 UTC: Omega resume (main phase)
- 2026-12-20 07:28:45 UTC: Stopped (stop-file)
- 2026-12-20 07:29:57 UTC: Stopped (stop-file)
- 2026-12-20 07:29:57 UTC: Stopped (stop-file)
- 2026-12-20 07:29:58 UTC: Stopped (stop-file)
- 2026-12-20 07:29:59 UTC: Stopped (stop-file)
- 2026-12-20 07:30:00 UTC: Stopped (stop-file)
- 2026-12-20 07:30:01 UTC: Stopped (stop-file)
- 2026-12-20 07:30:02 UTC: Stopped (stop-file)
- 2026-12-20 07:30:02 UTC: Stopped (stop-file)
- 2026-12-20 07:30:03 UTC: Stopped (stop-file)
- 2026-12-20 07:30:04 UTC: Stopped (stop-file)
- 2026-12-20 07:30:04 UTC: Stopped (stop-file)
- 2026-12-20 07:30:05 UTC: Stopped (stop-file)
- 2026-12-20 07:30:06 UTC: Stopped (stop-file)
- 2026-12-20 07:30:07 UTC: Stopped (stop-file)
- 2026-12-20 07:30:07 UTC: Stopped (stop-file)
- 2026-12-20 07:30:08 UTC: Stopped (stop-file)
- 2026-12-20 07:30:09 UTC: Stopped (stop-file)
- 2026-12-20 07:30:09 UTC: Stopped (stop-file)
- 2026-12-20 07:30:10 UTC: Stopped (stop-file)
- 2026-12-20 07:30:11 UTC: Stopped (stop-file)
- 2026-12-20 07:30:12 UTC: Stopped (stop-file)
- 2026-12-20 07:30:12 UTC: Stopped (stop-file)
- 2026-12-20 07:30:13 UTC: Stopped (stop-file)
- 2026-12-20 07:30:14 UTC: Stopped (stop-file)
- 2026-12-20 07:30:15 UTC: Stopped (stop-file)
- 2026-12-20 07:30:15 UTC: Stopped (stop-file)
- 2026-12-20 07:30:16 UTC: Stopped (stop-file)
- 2026-12-20 07:30:17 UTC: Stopped (stop-file)
- 2026-12-20 07:30:18 UTC: Stopped (stop-file)
- 2026-12-20 07:30:18 UTC: Stopped (stop-file)
- 2026-12-20 07:30:19 UTC: Stopped (stop-file)
- 2026-12-20 07:30:20 UTC: Stopped (stop-file)
- 2026-12-20 07:30:20 UTC: Stopped (stop-file)
- 2026-12-20 07:30:21 UTC: Stopped (stop-file)
- 2026-12-20 07:30:22 UTC: Stopped (stop-file)
- 2026-12-20 07:30:23 UTC: Stopped (stop-file)
- 2026-12-20 07:30:23 UTC: Stopped (stop-file)
- 2026-12-20 07:30:24 UTC: Stopped (stop-file)
- 2026-12-20 07:30:25 UTC: Stopped (stop-file)
- 2026-12-20 07:30:25 UTC: Stopped (stop-file)
- 2026-12-20 07:30:26 UTC: Stopped (stop-file)
- 2026-12-20 07:30:27 UTC: Stopped (stop-file)
- 2026-12-20 07:30:28 UTC: Stopped (stop-file)
- 2026-12-20 07:30:29 UTC: Stopped (stop-file)
- 2026-12-20 07:30:29 UTC: Stopped (stop file ./STOP present)
- 2026-12-20 07:30:29 UTC: Last logged event

## Cost

- Fixer spend from the run log: $1.98 over 151 Tirion attempt(s).
- Every attempt reported a cost.
- Cost counter in `fixer.json` (what the cost cap sees; includes rehearsals and the report intro): $4.20.
