# Night Janitor

A team of AI agents on Omega (Future AGI's agent framework) that works overnight on the fork
`rish7mish/joda-time` (Java 8, Maven). It picks safe SonarQube Cloud issues, fixes them, verifies
each fix, and opens pull requests on the fork only.

Status: skeleton and Scout are real. Fixer, Verifier and Reporter are stubs.

## How to run

```powershell
npm install
copy .env.example .env      # then set SONAR_TOKEN (never commit .env)
npm run scout               # dry run: classify issues, write state/queue.json, print the queue
npm run night               # run the Omega workflow (create a STOP file to halt)
npm test
npm run typecheck
```

Each file with SAFE issues is one work unit (one branch and one PR later); its issues are
fixed bottom-up (descending line order), each as its own verified commit.

## Architecture

```
            +-------+    +-------+    +----------+    +----------+
 Sonar  --> | Scout | -> | Fixer | -> | Verifier | -> | Reporter |
 Cloud      +-------+    +-------+    +----------+    +----------+
               |  classify SAFE/RISKY/NEVER   (stubs today)
               v
        state/queue.json  (merged by Sonar issue key, idempotent)
               |
        runs/<date>-night.jsonl  (append-only run log, committed as evidence)
```

Every step is idempotent because Omega re-runs the interrupted step on resume.
All GitHub targeting goes through `assertForkOnly`, which throws for any repo but the fork.

## Tools used

- Tirion: main build tool
- Omega: agent runtime
- SonarQube Cloud: issue source and quality gate
- Claude Code: used for the feasibility spike and pre-publish review

## License

MIT
