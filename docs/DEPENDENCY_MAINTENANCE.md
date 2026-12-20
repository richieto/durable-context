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
project dependencies. Normal install/build/audit/deploy gates remain unchanged.

| Tree | Location | Coverage |
| --- | --- | --- |
| root/workspaces | Repository manifests | Verify dependency-free; require a lock before new dependencies |

The audit reads committed lockfiles without installing project dependencies or
executing their lifecycle scripts.

## Findings and baselines

[The baseline](../.github/dependency-audit-baseline.json) records only reviewed,
exact advisory/package/dependency-path exceptions under [#136](https://github.com/richieto/norguez-tri/issues/136). It is not an
exception for an entire package, vulnerability count, severity or production tree.
This dependency-free repository has no baseline exceptions. High/critical,
production, newly introduced or escalated findings fail. Registry/command/report
errors and missing independent-tree coverage also fail; a failed audit is never
reported as a clean result. Resolved exceptions are reported for baseline cleanup.

Artifacts contain full npm JSON reports and `summary.json`/`summary.md`, retained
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
