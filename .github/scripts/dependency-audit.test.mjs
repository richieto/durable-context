import test from 'node:test';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { parseAudit, findingsFrom, evaluateFindings, verifyCoverage, cliVersionFrom, verifyLockManifest, runAudit as auditRunner, verifyNpmScope, manifestPathForLock, npmInvocation, productionPaths, workspaceManifestsFor } from './dependency-audit.mjs';

const finding = { tree: 'root', mode: 'full', package: 'glob', advisories: [{ url: 'https://github.com/advisories/GHSA-known', range: '<2.0.0', severity: 'moderate' }], nodes: [{ path: 'node_modules/parent/node_modules/glob', version: '1.0.0' }], severity: 'moderate' };
const packages = { [finding.nodes[0].path]: { version: '1.0.0' } };
const counts = { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 };
const report = { metadata: { vulnerabilities: counts }, vulnerabilities: { glob: { severity: 'moderate', nodes: [finding.nodes[0].path], via: [{ url: finding.advisories[0].url, range: '<2.0.0', severity: 'moderate' }] } } };
const root = { path: 'package.json', manifest: { name: 'root', private: true } };
const config = { schemaVersion: 1, npmVersion: '11.12.1', trees: [{ name: 'root', directory: '.' }] };

function runAudit(root, output, npm) {
  return auditRunner(root, output, (args, directory) => args[0] === '--version'
    ? { status: 0, stdout: JSON.parse(readFileSync(join(root, '.github/dependency-audit.json'))).npmVersion }
    : npm(args, directory));
}

test('known exact moderate findings remain visible without failing the audit', () => {
  const parsed = parseAudit({ status: 1, stdout: JSON.stringify(report) });
  const findings = findingsFrom(parsed, 'root', 'full', packages);
  assert.deepEqual(evaluateFindings(findings, [finding]), { unexpected: [], resolved: [] });
});

test('a new advisory fails even when the total vulnerability count is unchanged', () => {
  const changed = { ...finding, advisories: [{ ...finding.advisories[0], url: 'https://github.com/advisories/GHSA-new' }] };
  assert.deepEqual(evaluateFindings([changed], [finding]).unexpected, [changed]);
});

test('the same advisory on a new dependency path is not covered by the baseline', () => {
  const changed = { ...finding, nodes: [{ path: 'node_modules/new-parent/node_modules/glob', version: '1.0.0' }] };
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
  assert.throws(() => evaluateFindings([], [{ ...finding, nodes: [{ path: 'node_modules/*', version: '1.0.0' }] }]), /exact/);
  assert.throws(() => evaluateFindings([], [finding, finding]), /Duplicate/);
});

test('resolved findings are reported for baseline cleanup', () => {
  assert.deepEqual(evaluateFindings([], [finding], [{ tree: 'root', mode: 'full' }]), { unexpected: [], resolved: [finding] });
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
  const [item] = findingsFrom(indirect, 'root', 'full', { 'node_modules/archiver': { version: '1.0.0' } });
  assert.equal(item.package, 'archiver'); assert.deepEqual(item.advisories, [{ dependency: 'glob' }]);
  assert.deepEqual(item.nodes, [{ path: 'node_modules/archiver', version: '1.0.0' }]);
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

test('workspace-local audit paths remain structured findings; absolute/traversal paths fail', () => {
  const local = structuredClone(report);
  local.vulnerabilities.glob.nodes = ['apps/web/node_modules/glob'];
  assert.equal(findingsFrom(local, 'root', 'full', { 'apps/web/node_modules/glob': { version: '1.0.0' } })[0].nodes[0].path, 'apps/web/node_modules/glob');
  for (const node of ['/node_modules/glob', '../node_modules/glob', 'apps/../node_modules/glob', 'C:/node_modules/glob', 'apps\\node_modules\\glob', 'apps//node_modules/glob']) {
    local.vulnerabilities.glob.nodes = [node];
    assert.throws(() => findingsFrom(local, 'root', 'full', {}), /Invalid dependency path/);
  }
});

test('root and workspace lock snapshots must match dependency declarations', () => {
  const manifest = { dependencies: { a: '^1.0.0' }, devDependencies: { b: '^2.0.0' } };
  verifyLockManifest(manifest, structuredClone(manifest), 'workspace');
  for (const type of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const changed = structuredClone(manifest); changed[type] = { ...(changed[type] ?? {}), added: '^1.0.0' };
    assert.throws(() => verifyLockManifest(changed, manifest, 'workspace'), /Stale lockfile/);
  }
  assert.throws(() => verifyLockManifest({ dependencies: { a: '^2.0.0' } }, manifest, 'root'), /Stale lockfile/);
  assert.throws(() => verifyLockManifest(manifest, undefined, 'root'), /Missing/);
});

test('failed and skipped tree/mode pairs cannot establish baseline resolution', () => {
  assert.deepEqual(evaluateFindings([], [finding], []).resolved, []);
  assert.deepEqual(evaluateFindings([], [finding], [{ tree: 'root', mode: 'production' }]).resolved, []);
  assert.deepEqual(evaluateFindings([], [finding], [{ tree: 'root', mode: 'full' }]).resolved, [finding]);
});

const clean = { status: 0, stdout: JSON.stringify({ workspace: [], workspaces: null, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }, vulnerabilities: {} }) };
function fixture(extra, callback) {
  const directory = mkdtempSync(join(tmpdir(), 'audit-policy-test-'));
  const previousSummary = process.env.GITHUB_STEP_SUMMARY;
  delete process.env.GITHUB_STEP_SUMMARY;
  try {
    mkdirSync(join(directory, '.github'));
    const files = {
      'package.json': { name: 'fixture', private: true },
      'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'fixture' } } },
      '.github/dependency-audit.json': config,
      '.github/dependency-audit-baseline.json': { schemaVersion: 1, tracker: '#136', knownFindings: [finding] },
      ...extra,
    };
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), typeof value === 'string' ? value : JSON.stringify(value));
    }
    execFileSync('git', ['init', '-q', directory]);
    callback(directory, join(directory, 'output'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = previousSummary;
  }
}

test('coverage failures retain JSON, Markdown and Actions evidence without false resolutions', () => {
  fixture({ 'functions/package.json': { name: 'functions' } }, (directory, output) => {
    const previous = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = join(directory, 'actions-summary.md');
    try {
      assert.equal(runAudit(directory, output, () => { throw new Error('npm must not run'); }), false);
      const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
      assert.match(summary.errors[0], /Functions/); assert.deepEqual(summary.resolved, []);
      assert.match(readFileSync(join(output, 'summary.md'), 'utf8'), /Audit error/);
      assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8'), /Audit error/);
    } finally { if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = previous; }
  });
});

test('invalid configuration retains summary evidence', () => {
  fixture({ '.github/dependency-audit.json': 'invalid JSON' }, (directory, output) => {
    assert.equal(runAudit(directory, output, () => clean), false);
    assert.equal(JSON.parse(readFileSync(join(output, 'summary.json'))).errors.length, 1);
  });
});

test('a failed root audit preserves exceptions and still audits production', () => {
  fixture({}, (directory, output) => {
    const calls = [];
    assert.equal(runAudit(directory, output, (args) => {
      calls.push(args);
      return ['config', 'ci'].includes(args[0]) || args.includes('--omit=dev') ? clean : { status: 1, stdout: JSON.stringify({ error: { code: 'EAI_AGAIN' } }) };
    }), false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.equal(calls.length, 4); assert.equal(summary.reports.length, 1);
    assert.equal(summary.reports[0].mode, 'production'); assert.deepEqual(summary.resolved, []);
  });
});

test('a failed deployment CLI inspection cannot resolve its exceptions', () => {
  const cliFinding = { ...finding, tree: 'deployment-cli' };
  fixture({
    '.github/dependency-audit.json': { ...config, deploymentCli: { workflow: '.github/deploy.yml' } },
    '.github/deploy.yml': 'env:\n  FIREBASE_TOOLS_VERSION: "16.0.1"\n',
    '.github/dependency-audit-baseline.json': { schemaVersion: 1, tracker: '#136', knownFindings: [cliFinding] },
  }, (directory, output) => {
    assert.equal(runAudit(directory, output, (args) => args[0] === 'install' ? { status: 1, stdout: '', stderr: 'offline' } : clean), false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.equal(summary.reports.length, 2); assert.match(summary.errors[0], /inspection install failed/);
    assert.deepEqual(summary.resolved, []);
  });
});


test('a stale manifest fails before npm and retains error evidence', () => {
  fixture({ 'package.json': { name: 'fixture', dependencies: { added: '^1.0.0' } } }, (directory, output) => {
    let called = false;
    assert.equal(runAudit(directory, output, () => { called = true; return clean; }), false);
    assert.equal(called, false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.match(summary.errors[0], /Stale lockfile/); assert.deepEqual(summary.resolved, []);
  });
});

test('invalid baseline data also retains both summary files', () => {
  fixture({ '.github/dependency-audit-baseline.json': null }, (directory, output) => {
    assert.equal(runAudit(directory, output, () => clean), false);
    assert.match(JSON.parse(readFileSync(join(output, 'summary.json'))).errors[0], /Invalid reviewed baseline/);
    assert.match(readFileSync(join(output, 'summary.md'), 'utf8'), /Invalid reviewed baseline/);
  });
});


test('npm package-wide advisory and instance lists are retained without a Cartesian product', () => {
  const grouped = structuredClone(report);
  grouped.vulnerabilities.glob.nodes.push('apps/web/node_modules/glob');
  grouped.vulnerabilities.glob.via.push({ url: 'https://github.com/advisories/GHSA-other', range: '>=3 <4', severity: 'moderate' });
  const entries = findingsFrom(grouped, 'root', 'full', { ...packages, 'apps/web/node_modules/glob': { version: '3.0.0' } });
  assert.equal(entries.length, 1); assert.equal(entries[0].advisories.length, 2); assert.equal(entries[0].nodes.length, 2);
  assert.deepEqual(entries[0].nodes.map((node) => node.version).sort(), ['1.0.0', '3.0.0']);
});

test('changed locked versions or advisory ranges require new baseline review', () => {
  for (const changed of [
    { ...finding, nodes: [{ ...finding.nodes[0], version: '1.1.0' }] },
    { ...finding, advisories: [{ ...finding.advisories[0], range: '<3.0.0' }] },
  ]) assert.deepEqual(evaluateFindings([changed], [finding]).unexpected, [changed]);
});

test('full and production audits explicitly choose included dependency types', () => {
  fixture({}, (directory, output) => {
    const calls = []; runAudit(directory, output, (args) => { if (args[0] === 'audit') calls.push(args); return clean; });
    assert.ok(calls[0].includes('--include=dev')); assert.ok(!calls[0].includes('--omit=dev'));
    assert.ok(calls[1].includes('--omit=dev')); assert.ok(!calls[1].includes('--include=dev'));
    for (const args of calls) for (const type of ['prod', 'peer', 'optional']) assert.ok(args.includes('--include=' + type));
  });
});


test('an active package with a changed aggregate is new evidence, not a resolved exception', () => {
  const changed = { ...finding, advisories: [{ ...finding.advisories[0], range: '<3.0.0' }] };
  const result = evaluateFindings([changed], [finding], [{ tree: 'root', mode: 'full' }]);
  assert.deepEqual(result.unexpected, [changed]); assert.deepEqual(result.resolved, []);
});


test('workspace membership declarations must match the owning lock snapshot', () => {
  const manifest = { workspaces: ['apps/*', 'packages/*'] };
  verifyLockManifest(manifest, structuredClone(manifest), 'root');
  for (const changed of [{}, { workspaces: ['apps/*'] }, { workspaces: ['apps/*', 'packages/*', 'tools/*'] }]) {
    assert.throws(() => verifyLockManifest(changed, manifest, 'root'), /Stale lockfile workspaces/);
  }
});

test('workspace membership drift fails before auditing with retained error evidence', () => {
  fixture({
    'package.json': { name: 'fixture', workspaces: ['apps/*'] },
    'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'fixture', workspaces: ['apps/*', 'packages/*'] } } },
  }, (directory, output) => {
    let called = false;
    assert.equal(runAudit(directory, output, () => { called = true; return clean; }), false);
    assert.equal(called, false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.match(summary.errors[0], /Stale lockfile workspaces/); assert.deepEqual(summary.resolved, []);
  });
});


test('an incomplete locked graph cannot yield a successful or resolved audit', () => {
  fixture({}, (directory, output) => {
    const calls = [];
    assert.equal(runAudit(directory, output, (args) => { if (args[0] === 'config') return clean; calls.push(args); return { status: 1, stdout: 'missing locked dependency' }; }), false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.equal(calls.length, 1); assert.equal(calls[0][0], 'ci');
    assert.ok(calls[0].includes('--dry-run')); assert.ok(calls[0].includes('--ignore-scripts'));
    assert.match(summary.errors[0], /Lock graph validation failed/);
    assert.deepEqual(summary.reports, []); assert.deepEqual(summary.resolved, []);
  });
});

test('retained summary includes accepted normalized findings and their locked versions', () => {
  fixture({ 'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'fixture' }, ...packages } } }, (directory, output) => {
    assert.equal(runAudit(directory, output, (args) => args[0] === 'audit' && !args.includes('--omit=dev') ? { status: 1, stdout: JSON.stringify(report) } : clean), true);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.deepEqual(summary.findings, [finding]); assert.deepEqual(summary.unexpected, []);
    assert.equal(summary.findings[0].nodes[0].version, '1.0.0');
  });
});


test('workspace selectors and disabled-workspace settings cannot silently narrow an audit', () => {
  verifyNpmScope({ workspace: [], workspaces: null });
  for (const config of [{ workspace: ['apps/web'], workspaces: null }, { workspace: [], workspaces: false }, { workspace: [], workspaces: true }, {}]) {
    assert.throws(() => verifyNpmScope(config), /filtering/);
  }
});

test('effective workspace filtering prevents a complete or resolved report', () => {
  fixture({}, (directory, output) => {
    assert.equal(runAudit(directory, output, () => ({ status: 0, stdout: JSON.stringify({ workspace: ['apps/web'], workspaces: null }) })), false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.match(summary.errors[0], /filtering/); assert.deepEqual(summary.reports, []); assert.deepEqual(summary.resolved, []);
  });
});

test('online audits explicitly cover standalone trees or every workspace plus the root', () => {
  for (const workspaces of [undefined, ['apps/*']]) {
    fixture({
      'package.json': { name: 'fixture', workspaces },
      'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'fixture', workspaces } } },
    }, (directory, output) => {
      const calls = []; runAudit(directory, output, (args) => { calls.push(args); return clean; });
      for (const args of calls.filter((args) => args[0] !== 'config')) {
        assert.ok(args.includes('--offline=false'));
        assert.ok(args.includes(workspaces ? '--workspaces=true' : '--workspaces=false'));
        if (workspaces) assert.ok(args.includes('--include-workspace-root=true'));
      }
    });
  }
});


test('Git and lock manifest keys remain portable forward-slash paths', () => {
  assert.equal(manifestPathForLock('package-lock.json', ''), 'package.json');
  assert.equal(manifestPathForLock('package-lock.json', 'apps/web'), 'apps/web/package.json');
  assert.equal(manifestPathForLock('functions/package-lock.json', ''), 'functions/package.json');
});

test('Windows npm shims resolve to a Node CLI invocation without a shell', () => {
  for (const layout of ['global', 'local', 'adjacent']) {
    const directory = mkdtempSync(join(tmpdir(), 'npm-launcher-test-'));
    try {
      const launcher = layout === 'local' ? join(directory, 'node_modules/.bin/npm.cmd') : join(directory, 'npm.cmd');
      const cli = layout === 'global' ? join(directory, 'node_modules/npm/bin/npm-cli.js') : layout === 'local' ? join(directory, 'node_modules/npm/bin/npm-cli.js') : join(directory, 'npm-cli.js');
      mkdirSync(dirname(launcher), { recursive: true }); mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(launcher, 'This shim must not execute'); writeFileSync(cli, 'console.log("fixture-cli")');
      const invocation = npmInvocation('win32', launcher);
      assert.equal(invocation.command, process.execPath);
      assert.equal(execFileSync(invocation.command, [...invocation.prefix, '--version'], { encoding: 'utf8' }).trim(), 'fixture-cli');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

test('the selected npm launcher executes on the actual host', () => {
  const invocation = npmInvocation();
  const version = execFileSync(invocation.command, [...invocation.prefix, '--version'], { encoding: 'utf8', timeout: 15_000 }).trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  if (process.env.AUDIT_EXPECTED_NPM) assert.equal(version, process.env.AUDIT_EXPECTED_NPM);
});


test('production reachability follows declarations despite stale dev flags', () => {
  const reached = productionPaths({
    '': { dependencies: { parent: '1.0.0' } },
    'node_modules/parent': { version: '1.0.0', dev: true, dependencies: { glob: '1.0.0' } },
    'node_modules/parent/node_modules/glob': { version: '1.0.0', dev: true },
  });
  assert.ok(reached.has('node_modules/parent')); assert.ok(reached.has('node_modules/parent/node_modules/glob'));
});

test('production traversal handles workspace links, peers, optional edges and development exclusions', () => {
  const reached = productionPaths({
    '': { devDependencies: { development: '1' } },
    'apps/web': { dependencies: { local: '*' }, optionalDependencies: { unavailable: '1' } },
    'node_modules/local': { link: true, resolved: 'packages/local' },
    'packages/local': { dependencies: { runtime: '1' }, devDependencies: { development: '1' } },
    'node_modules/runtime': { version: '1', peerDependencies: { peer: '1', missing: '1' } },
    'node_modules/peer': { version: '1', dev: true },
    'node_modules/development': { version: '1', dev: true },
  });
  for (const path of ['apps/web', 'node_modules/local', 'packages/local', 'node_modules/runtime', 'node_modules/peer']) assert.ok(reached.has(path));
  assert.ok(!reached.has('node_modules/development'));
});

test('production traversal rejects missing required nodes while tolerating absent optional nodes', () => {
  assert.throws(() => productionPaths({ '': { dependencies: { absent: '1' } } }), /Missing required/);
  assert.deepEqual([...productionPaths({ '': { optionalDependencies: { absent: '1' } } })], ['']);
});

test('a clean production report cannot hide a baselined finding behind a stale dev flag', () => {
  fixture({
    'package.json': { name: 'fixture', dependencies: { parent: '1.0.0' } },
    'package-lock.json': { lockfileVersion: 3, packages: {
      '': { name: 'fixture', dependencies: { parent: '1.0.0' } },
      'node_modules/parent': { version: '1.0.0', dependencies: { glob: '1.0.0' } },
      [finding.nodes[0].path]: { version: '1.0.0', dev: true },
    } },
  }, (directory, output) => {
    assert.equal(runAudit(directory, output, (args) => args[0] === 'audit' && !args.includes('--omit=dev') ? { status: 1, stdout: JSON.stringify(report) } : clean), false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.equal(summary.errors.length, 0); assert.equal(summary.unexpected.length, 1);
    assert.equal(summary.unexpected[0].productionReachable, true);
  });
});

test('production-reachable findings cannot be accepted as development baselines', () => {
  const runtime = { ...finding, productionReachable: true };
  assert.deepEqual(evaluateFindings([runtime], [finding]).unexpected, [runtime]);
  assert.throws(() => evaluateFindings([], [runtime]), /Baselines/);
});


test('a project tree cannot acquire tooling exemptions by using the deployment-cli name', () => {
  const runtimeFinding = { ...finding, tree: 'deployment-cli' };
  fixture({
    'package.json': { name: 'fixture', dependencies: { parent: '1.0.0' } },
    'package-lock.json': { lockfileVersion: 3, packages: {
      '': { name: 'fixture', dependencies: { parent: '1.0.0' } },
      'node_modules/parent': { version: '1.0.0', dependencies: { glob: '1.0.0' } },
      [finding.nodes[0].path]: { version: '1.0.0', dev: true },
    } },
    '.github/dependency-audit.json': { ...config, trees: [{ name: 'deployment-cli', directory: '.' }] },
    '.github/dependency-audit-baseline.json': { schemaVersion: 1, tracker: '#136', knownFindings: [runtimeFinding] },
  }, (directory, output) => {
    assert.equal(runAudit(directory, output, (args) => args[0] === 'audit' && !args.includes('--omit=dev') ? { status: 1, stdout: JSON.stringify(report) } : clean), false);
    assert.equal(JSON.parse(readFileSync(join(output, 'summary.json'))).unexpected[0].productionReachable, true);
    assert.match(readFileSync(join(output, 'summary.md'), 'utf8'), /production-reachable/);
  });
});


test('workspace membership comes from current npm discovery, not stale lock entries', () => {
  fixture({
    'package.json': { name: 'fixture', workspaces: ['apps/*'] },
    'apps/web/package.json': { name: 'web' },
    'packages/removed/package.json': { name: 'removed' },
  }, (directory) => {
    assert.deepEqual(workspaceManifestsFor(directory, { workspaces: ['apps/*'] }), ['apps/web/package.json']);
  });
});

test('removing workspace membership from both snapshots cannot hide an independent manifest', () => {
  fixture({
    'package.json': { name: 'fixture', workspaces: ['apps/*'] },
    'apps/web/package.json': { name: 'web' },
    'packages/removed/package.json': { name: 'removed' },
    'package-lock.json': { lockfileVersion: 3, packages: {
      '': { name: 'fixture', workspaces: ['apps/*'] },
      'apps/web': { name: 'web' },
      'packages/removed': { name: 'removed' },
    } },
  }, (directory, output) => {
    let called = false;
    assert.equal(runAudit(directory, output, () => { called = true; return clean; }), false);
    assert.equal(called, false);
    assert.match(JSON.parse(readFileSync(join(output, 'summary.json'))).errors[0], /not covered.*packages\/removed/);
  });
});


test('an array cannot establish an empty vulnerability map', () => {
  const malformed = JSON.parse(clean.stdout); malformed.vulnerabilities = [];
  assert.throws(() => parseAudit({ status: 0, stdout: JSON.stringify(malformed) }), /Invalid npm audit report/);
});

test('every registry operation forces public advisory scope and online mode', () => {
  fixture({}, (directory, output) => {
    const calls = []; runAudit(directory, output, (args) => { calls.push(args); return clean; });
    for (const args of calls.filter((args) => ['ci', 'audit', 'install'].includes(args[0]))) {
      assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
      assert.ok(args.includes('--scope=')); assert.ok(args.includes('--offline=false'));
    }
  });
});

test('the actual audit transport must match the reviewed npm pin', () => {
  fixture({}, (directory, output) => {
    assert.equal(auditRunner(directory, output, () => ({ status: 0, stdout: '99.0.0' })), false);
    const summary = JSON.parse(readFileSync(join(output, 'summary.json')));
    assert.match(summary.errors[0], /Expected npm 11\.12\.1/); assert.deepEqual(summary.reports, []); assert.deepEqual(summary.resolved, []);
  });
});

test('an explicit npm CLI path is executed through Node and validated', () => {
  const previous = process.env.AUDIT_NPM_CLI;
  const directory = mkdtempSync(join(tmpdir(), 'explicit-npm-cli-test-'));
  try {
    const cli = join(directory, 'npm-cli.js'); writeFileSync(cli, 'console.log("11.12.1")');
    process.env.AUDIT_NPM_CLI = cli;
    const invocation = npmInvocation();
    assert.equal(invocation.command, process.execPath); assert.deepEqual(invocation.prefix, [cli]);
    assert.equal(execFileSync(invocation.command, [...invocation.prefix, '--version'], { encoding: 'utf8' }).trim(), '11.12.1');
    process.env.AUDIT_NPM_CLI = 'relative/npm-cli.js'; assert.throws(() => npmInvocation(), /absolute/);
  } finally {
    if (previous === undefined) delete process.env.AUDIT_NPM_CLI; else process.env.AUDIT_NPM_CLI = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
