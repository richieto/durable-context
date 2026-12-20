# Dependency maintenance

Routine npm version PRs are paused where Dependabot is configured. Curated updates
follow [tracker #133](https://github.com/richieto/norguez-tri/issues/133): latest
main, an isolated branch, supported dependencies and reviewed scripts, normal
CI/Copilot validation, then ordinary deployment verification.

GitHub vulnerability alerts are a separate repository setting and must remain
enabled. `open-pull-requests-limit: 0` does not disable alerts or the separate
security-update PR mechanism. Automatic security-update settings are preserved;
verify alerting when creating a new clone.

## Scheduled coverage

[Dependency security audit](../.github/workflows/dependency-audit.yml) runs daily
at 05:18 UTC, on relevant PR/main changes, and manually.
It has read-only repository permissions and does not deploy, commit or update
project dependencies. PRs additionally validate the same runner on Windows;
scheduled and production-main audits run on Linux. Normal install/build/audit/
deploy gates remain unchanged.

| Tree | Location | Coverage |
| --- | --- | --- |
| root/workspaces | Repository manifests | Verify dependency-free; require a lock before new dependencies |

The audit first validates each committed graph with `npm ci --dry-run
--ignore-scripts`, then reads the lock for security findings. The dry-run checks
required edges, versions and workspace links without installing project
dependencies or executing lifecycle scripts. Functions keeps strict peer checks.

## Findings and baselines

[The baseline](../.github/dependency-audit-baseline.json) records reviewed package
aggregates under [#136](https://github.com/richieto/norguez-tri/issues/136): the
exact npm advisory/dependency-edge list, advisory ranges, affected paths and
locked versions. npm reports these lists at package scope; the audit does not
invent per-instance advisory assignments. Any aggregate change requires review;
there are no whole-package, count-based or production exceptions.
This dependency-free repository has no baseline exceptions. High/critical and
production findings, changed aggregates, stale manifests/locks and registry or
reporting errors fail. Full mode explicitly includes development dependencies. Audits force online
advisory requests and explicit root/workspace coverage; effective npm workspace
filters are rejected instead of silently narrowing coverage.
Only a completed tree/mode audit can establish resolution, and an active package
with changed evidence is never described as resolved.

Setup and coverage failures also retain error summaries. An always-running
fallback records incomplete setup/test runs without invoking an unverified npm. Artifacts contain all normalized findings (including accepted aggregates and
locked versions), graph-check logs, full npm JSON reports and `summary.json`/`summary.md`, retained
for 30 days. Every run also writes the summary to GitHub Actions. A failure should
be triaged against #136 and the source lock before updating any exception. Shrink
the baseline when fixes land; adding an external dependency requires a committed
lockfile and the corresponding audit coverage.

Run locally with Node 24:

```sh
node --test .github/scripts/dependency-audit.test.mjs
node .github/scripts/dependency-audit.mjs
```

Local reports go to a temporary directory, or `AUDIT_OUTPUT_DIR` when set. Keep
available-version review and supported-major pilots in the maintenance tracker;
the scheduled job reports security drift and never creates routine version PRs.
