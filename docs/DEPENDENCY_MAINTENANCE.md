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
invent per-instance advisory assignments. Current workspace membership is discovered with the selected npm’s own
workspace resolver, so stale lock entries cannot cover removed workspaces.
Any aggregate change requires review;
there are no whole-package, count-based or production exceptions. Project
findings reachable from declared runtime/workspace dependencies are rejected
even when stale lockfile `dev` flags would hide them from the production report.
The isolated deployment-CLI tree remains tooling, not a project runtime.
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

## Approved policy and settings verification

The owner approved replacing routine version PRs with curated maintenance and
security audits, with no vulnerability exceptions in this dependency-free repository. This accepts no production or
high/critical finding; the baseline records the exact reviewed evidence.

Repository settings were independently checked at `2026-12-20T10:00:04.583477+00:00`: `GET /repos/richieto/durable-context/vulnerability-alerts` returned **HTTP 204**
(alerts enabled). Automatic security-update PRs remain disabled, preserving their
existing setting. This is dated verification; recheck these separate GitHub
settings when creating a clone or changing repository security policy.

## Advisory source and npm selection

Audit/graph commands explicitly select the public `https://registry.npmjs.org/`
registry and an empty registry scope. Configured mirrors cannot substitute an
incomplete advisory source. The actual executed npm must match `npmVersion` in
`.github/dependency-audit.json` before coverage or baseline acceptance.

For a shim that redirects to a different npm installation, set `AUDIT_NPM_CLI`
to the absolute `npm-cli.js` for the reviewed pin. The runner invokes that file
through Node without a shell and verifies its version. On Windows, for example:

```powershell
$env:AUDIT_NPM_CLI = Join-Path (npm prefix --global) 'node_modules/npm/bin/npm-cli.js'
node .github/scripts/dependency-audit.mjs
```
