import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAudit, findingsFrom, evaluateFindings, verifyCoverage, cliVersionFrom } from './dependency-audit.mjs';

const finding = { tree: 'root', mode: 'full', package: 'glob', advisory: 'https://github.com/advisories/GHSA-known', node: 'node_modules/parent/node_modules/glob', severity: 'moderate' };
const counts = { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 };
const report = { metadata: { vulnerabilities: counts }, vulnerabilities: { glob: { severity: 'moderate', nodes: [finding.node], via: [{ url: finding.advisory, severity: 'moderate' }] } } };
const root = { path: 'package.json', manifest: { name: 'root', private: true } };
const config = { schemaVersion: 1, trees: [{ name: 'root', directory: '.' }] };

test('known exact moderate findings remain visible without failing the audit', () => {
  const parsed = parseAudit({ status: 1, stdout: JSON.stringify(report) });
  const findings = findingsFrom(parsed, 'root', 'full');
  assert.deepEqual(evaluateFindings(findings, [finding]), { unexpected: [], resolved: [] });
});

test('a new advisory fails even when the total vulnerability count is unchanged', () => {
  const changed = { ...finding, advisory: 'https://github.com/advisories/GHSA-new' };
  assert.deepEqual(evaluateFindings([changed], [finding]).unexpected, [changed]);
});

test('the same advisory on a new dependency path is not covered by the baseline', () => {
  const changed = { ...finding, node: 'node_modules/new-parent/node_modules/glob' };
  assert.deepEqual(evaluateFindings([changed], [finding]).unexpected, [changed]);
});

test('severity increases and high/critical findings fail', () => {
  for (const severity of ['high', 'critical']) {
    const changed = { ...finding, severity };
    assert.deepEqual(evaluateFindings([changed], [finding]).unexpected, [changed]);
  }
  assert.throws(() => evaluateFindings([], [{ ...finding, severity: 'high' }]), /Baselines/);
});

test('production and independent Functions findings cannot use root development exceptions', () => {
  for (const changed of [{ ...finding, mode: 'production' }, { ...finding, tree: 'functions' }]) {
    assert.deepEqual(evaluateFindings([changed], [finding]).unexpected, [changed]);
  }
  assert.throws(() => evaluateFindings([], [{ ...finding, mode: 'production' }]), /Baselines/);
});

test('baseline entries require exact advisories and paths', () => {
  assert.throws(() => evaluateFindings([], [{ ...finding, node: 'node_modules/*' }]), /exact/);
  assert.throws(() => evaluateFindings([], [finding, finding]), /Duplicate/);
});

test('resolved findings are reported for baseline cleanup', () => {
  assert.deepEqual(evaluateFindings([], [finding]), { unexpected: [], resolved: [finding] });
});

test('registry errors, malformed output, inconsistent counts and command failures fail closed', () => {
  for (const input of [
    { status: 1, stdout: JSON.stringify({ error: { code: 'EAI_AGAIN' } }) },
    { status: 0, stdout: '{}' },
    { status: 0, stdout: 'not json' },
    { status: 2, stdout: JSON.stringify(report) },
    { status: null, signal: 'SIGTERM', stdout: '' },
    { status: 0, stdout: JSON.stringify({ ...report, metadata: { vulnerabilities: { ...counts, high: 1 } } }) },
  ]) assert.throws(() => parseAudit(input));
});

test('indirect effects retain their package/path identity', () => {
  const indirect = { ...report, vulnerabilities: { archiver: { severity: 'moderate', nodes: ['node_modules/archiver'], via: ['glob'] } } };
  const [item] = findingsFrom(indirect, 'root', 'full');
  assert.equal(item.package, 'archiver'); assert.equal(item.advisory, 'dependency:glob');
  assert.equal(item.node, 'node_modules/archiver');
});

test('missing Functions configuration and unexpected lockfiles fail coverage checks', () => {
  const functions = { path: 'functions/package.json', manifest: { name: 'functions' } };
  assert.throws(() => verifyCoverage(config, [root, functions], ['package-lock.json', 'functions/package-lock.json']), /Unaudited/);
  assert.throws(() => verifyCoverage(config, [root, functions], ['package-lock.json']), /Functions/);
  assert.throws(() => verifyCoverage(config, [root], ['package-lock.json', 'other/package-lock.json']), /Unaudited/);
});

test('configured independent trees require their own committed lock', () => {
  const expanded = { schemaVersion: 1, trees: [...config.trees, { name: 'functions', directory: 'functions' }] };
  const functions = { path: 'functions/package.json', manifest: { name: 'functions' } };
  assert.throws(() => verifyCoverage(expanded, [root, functions], ['package-lock.json']), /Missing lockfile/);
  assert.deepEqual(verifyCoverage(expanded, [root, functions], ['package-lock.json', 'functions/package-lock.json']), { dependencyFree: false });
});

test('dependency-free workspaces need no fabricated lock, but a new dependency requires one', () => {
  const member = { path: 'packages/library/package.json', manifest: { name: 'library' } };
  assert.deepEqual(verifyCoverage(config, [root, member], []), { dependencyFree: true });
  for (const type of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.throws(() => verifyCoverage(config, [root, { ...member, manifest: { ...member.manifest, [type]: { added: '^1.0.0' } } }], []), /committed lockfile/);
  }
});

test('deployment CLI audit reads its exact version from the deployment workflow', () => {
  assert.equal(cliVersionFrom('env:\n  FIREBASE_TOOLS_VERSION: "16.0.1"\n'), '16.0.1');
  assert.equal(cliVersionFrom('env:\n  FIREBASE_TOOLS_VERSION: "16.0.2"\n'), '16.0.2');
  assert.throws(() => cliVersionFrom('env:\n  FIREBASE_TOOLS_VERSION: latest\n'), /exact/);
  assert.throws(() => cliVersionFrom('FIREBASE_TOOLS_VERSION: "16.0.1"\nFIREBASE_TOOLS_VERSION: "16.0.2"'), /one exact/);
});


test('new independent manifests cannot silently bypass an existing root audit', () => {
  const member = { path: 'packages/library/package.json', manifest: { name: 'library', dependencies: { external: '^1.0.0' } } };
  assert.throws(() => verifyCoverage(config, [root, member], ['package-lock.json']), /not covered/);
  assert.deepEqual(verifyCoverage(config, [root, member], ['package-lock.json'], [member.path]), { dependencyFree: false });
});
