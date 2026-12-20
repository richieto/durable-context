import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, dirname, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const severityRank = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const fingerprint = (f) => JSON.stringify([f.tree, f.mode, f.package, f.advisory, f.node]);
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const ensure = (condition, message) => { if (!condition) throw new Error(message); };

export function parseAudit({ status, stdout, error, signal }) {
  ensure(!error && !signal, `npm audit did not complete: ${error?.message ?? signal}`);
  ensure(status === 0 || status === 1, `npm audit exited ${status}`);
  const report = JSON.parse(stdout);
  ensure(!report.error, `npm audit error: ${report.error?.code ?? report.error?.message}`);
  ensure(report.metadata?.vulnerabilities && report.vulnerabilities && typeof report.vulnerabilities === 'object', 'Invalid npm audit report');
  const count = report.metadata.vulnerabilities.total;
  ensure(Number.isInteger(count) && count >= 0, 'Missing vulnerability total');
  let sum = 0;
  for (const severity of Object.keys(severityRank)) {
    const value = report.metadata.vulnerabilities[severity];
    ensure(Number.isInteger(value) && value >= 0, `Invalid ${severity} count`); sum += value;
  }
  ensure(sum === count, 'Inconsistent vulnerability counts');
  const actual = Object.fromEntries(Object.keys(severityRank).map((key) => [key, 0]));
  for (const record of Object.values(report.vulnerabilities)) {
    ensure(Object.hasOwn(actual, record.severity), 'Invalid vulnerability severity'); actual[record.severity] += 1;
  }
  ensure(Object.keys(actual).every((key) => actual[key] === report.metadata.vulnerabilities[key]), 'Inconsistent severity classifications');
  ensure((count === 0) === (Object.keys(report.vulnerabilities).length === 0), 'Inconsistent vulnerability report');
  ensure(status !== 1 || count > 0, 'npm audit failed without vulnerability results');
  return report;
}

export function findingsFrom(report, tree, mode) {
  const findings = [];
  for (const [name, record] of Object.entries(report.vulnerabilities)) {
    ensure(Object.hasOwn(severityRank, record.severity), `Unknown severity for ${name}`);
    ensure(Array.isArray(record.nodes) && record.nodes.length && Array.isArray(record.via) && record.via.length, `Missing advisory/path data for ${name}`);
    for (const via of record.via) {
      const advisory = typeof via === 'string' ? `dependency:${via}` : via.url ?? (Number.isInteger(via.source) ? `npm:${via.source}` : null);
      ensure(advisory && (typeof via === 'string' || Object.hasOwn(severityRank, via.severity)), `Invalid advisory for ${name}`);
      const severity = typeof via === 'string' ? record.severity : via.severity;
      // Preserve the more severe package classification for indirect effects.
      const effective = severityRank[record.severity] > severityRank[severity] ? record.severity : severity;
      for (const node of record.nodes) {
        ensure(typeof node === 'string' && node.startsWith('node_modules/'), `Invalid dependency path for ${name}`);
        findings.push({ tree, mode, package: name, advisory, node, severity: effective });
      }
    }
  }
  return findings;
}

export function evaluateFindings(findings, known) {
  const baseline = new Map();
  for (const entry of known) {
    ensure(entry.mode === 'full' && severityRank[entry.severity] <= severityRank.moderate, 'Baselines may only record low/moderate development-tool findings');
    for (const key of ['tree', 'package', 'advisory', 'node']) ensure(typeof entry[key] === 'string' && entry[key].length && !entry[key].includes('*'), 'Baseline entries must use exact paths and advisories');
    ensure(!baseline.has(fingerprint(entry)), 'Duplicate baseline finding');
    baseline.set(fingerprint(entry), entry);
  }
  const unexpected = findings.filter((finding) => {
    const previous = baseline.get(fingerprint(finding));
    return finding.mode === 'production' || severityRank[finding.severity] >= severityRank.high || !previous || severityRank[finding.severity] > severityRank[previous.severity];
  });
  const active = new Set(findings.map(fingerprint));
  return { unexpected, resolved: known.filter((entry) => !active.has(fingerprint(entry))) };
}

export function verifyCoverage(config, manifests, locks, workspaceManifests = []) {
  ensure(config.schemaVersion === 1 && Array.isArray(config.trees) && config.trees.length, 'Invalid audit tree configuration');
  const paths = new Set();
  const names = new Set();
  for (const tree of config.trees) {
    ensure(typeof tree.directory === 'string' && !isAbsolute(tree.directory) && !tree.directory.split('/').includes('..'), 'Audit directories must stay within the repository');
    ensure(typeof tree.name === 'string' && /^[a-z0-9-]+$/.test(tree.name) && !names.has(tree.name), 'Tree names must be unique');
    const directory = tree.directory === '.' ? '' : tree.directory.replace(/\/$/, '');
    ensure(!paths.has(directory), 'Duplicate audit directory'); paths.add(directory); names.add(tree.name);
    ensure(manifests.some((m) => m.path === `${directory ? `${directory}/` : ''}package.json`), `Missing manifest for ${tree.name}`);
  }
  for (const lock of locks) {
    const directory = lock === 'package-lock.json' ? '' : lock.slice(0, -'/package-lock.json'.length);
    ensure(paths.has(directory), `Unaudited lockfile: ${lock}`);
    ensure(manifests.some((m) => m.path === `${directory ? `${directory}/` : ''}package.json`), `Orphan lockfile: ${lock}`);
  }
  if (manifests.some((m) => m.path === 'functions/package.json')) ensure(paths.has('functions'), 'Independent Functions tree is not configured');
  if (!locks.length) {
    ensure(config.trees.length === 1 && paths.has(''), 'Only dependency-free repositories can omit lockfiles');
    ensure(manifests.every(({ manifest }) => ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].every((type) => !Object.keys(manifest[type] ?? {}).length)), 'Dependencies require a committed lockfile before audit');
    return { dependencyFree: true };
  }
  for (const directory of paths) ensure(locks.includes(`${directory ? `${directory}/` : ''}package-lock.json`), `Missing lockfile for ${directory || 'root'}`);
  const configured = [...paths].map((directory) => `${directory ? `${directory}/` : ''}package.json`);
  for (const { path } of manifests) ensure(configured.includes(path) || workspaceManifests.includes(path), `Manifest is not covered by an audited lockfile: ${path}`);
  return { dependencyFree: false };
}

export function cliVersionFrom(workflow) {
  const values = [...workflow.matchAll(/^\s*FIREBASE_TOOLS_VERSION:\s*["']?(\d+\.\d+\.\d+)["']?\s*$/gm)];
  ensure(values.length === 1, 'Expected one exact FIREBASE_TOOLS_VERSION in the deployment workflow');
  return values[0][1];
}

function executeNpm(args, cwd) {
  return spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
}

export function runAudit(root, output) {
  mkdirSync(output, { recursive: true });
  const config = json(join(root, '.github/dependency-audit.json'));
  const baseline = json(join(root, '.github/dependency-audit-baseline.json'));
  ensure(baseline.schemaVersion === 1 && Array.isArray(baseline.knownFindings) && baseline.tracker, 'Invalid reviewed baseline');
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'package.json', '**/package.json', 'package-lock.json', '**/package-lock.json'], { cwd: root, encoding: 'utf8' }).split('\0').filter((file) => file && existsSync(join(root, file)));
  const unique = [...new Set(files)];
  const manifests = unique.filter((file) => file.endsWith('package.json')).map((path) => ({ path, manifest: json(join(root, path)) }));
  const locks = unique.filter((file) => file.endsWith('package-lock.json'));
  const workspaceManifests = locks.flatMap((file) => {
    const directory = dirname(file);
    return Object.keys(json(join(root, file)).packages ?? {}).filter((entry) => entry && !entry.split('/').includes('node_modules')).map((entry) => join(directory, entry, 'package.json'));
  });
  const coverage = verifyCoverage(config, manifests, locks, workspaceManifests);
  const before = new Map(locks.map((file) => [file, hash(join(root, file))]));
  const reports = [], findings = [];
  const summary = { checkedAt: new Date().toISOString(), dependencyFree: coverage.dependencyFree, reports, errors: [] };
  const audit = (name, directory, mode) => {
    const raw = executeNpm(['audit', '--package-lock-only', '--json', ...(mode === 'production' ? ['--omit=dev'] : [])], directory);
    writeFileSync(join(output, `${name}-${mode}.json`), raw.stdout || '{}');
    const report = parseAudit(raw);
    findings.push(...findingsFrom(report, name, mode));
    reports.push({ tree: name, mode, counts: report.metadata.vulnerabilities });
    if (report.metadata.vulnerabilities.high + report.metadata.vulnerabilities.critical > 0) summary.errors.push(`${name}/${mode}: high/critical findings cannot be baselined`);
  };
  try {
    if (!coverage.dependencyFree) {
      for (const tree of config.trees) {
        audit(tree.name, resolve(root, tree.directory), 'full');
        audit(tree.name, resolve(root, tree.directory), 'production');
      }
    }
    if (config.deploymentCli) {
      const version = cliVersionFrom(readFileSync(join(root, config.deploymentCli.workflow), 'utf8'));
      const directory = mkdtempSync(join(tmpdir(), 'deployment-cli-audit-'));
      try {
        writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'deployment-cli-audit', private: true, dependencies: { 'firebase-tools': version } }));
        const install = executeNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], directory);
        writeFileSync(join(output, 'deployment-cli-install.log'), `${install.stdout ?? ''}${install.stderr ?? ''}`);
        ensure(install.status === 0 && !install.error && !install.signal, `Pinned deployment CLI inspection install failed (${install.status})`);
        summary.deploymentCliVersion = version;
        audit('deployment-cli', directory, 'full');
      } finally { rmSync(directory, { recursive: true, force: true }); }
    }
  } catch (error) { summary.errors.push(error.message); }
  for (const [file, digest] of before) if (hash(join(root, file)) !== digest) summary.errors.push(`Audit mutated lockfile: ${file}`);
  const result = evaluateFindings(findings, baseline.knownFindings);
  Object.assign(summary, result);
  writeFileSync(join(output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const lines = ['## Dependency security audit', '', '| Tree | Mode | Total | High/critical |', '| --- | --- | ---: | ---: |', ...reports.map((r) => `| ${r.tree} | ${r.mode} | ${r.counts.total} | ${r.counts.high + r.counts.critical} |`), '', `New/escalated findings: **${result.unexpected.length}**. Resolved baseline entries: **${result.resolved.length}**. Audit errors: **${summary.errors.length}**.`, '', `Known exact advisory/path exceptions: ${baseline.tracker}.`, coverage.dependencyFree ? 'No external npm dependencies are declared; lockfile audit is not applicable.' : '', ...summary.errors.map((error) => `- Audit error: ${error.replaceAll('\n', ' ')}`), ...result.unexpected.map((f) => `- ${f.severity}: ${f.tree}/${f.mode} ${f.package} ${f.advisory} (${f.node})`), ''];
  writeFileSync(join(output, 'summary.md'), lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
  console.log(JSON.stringify({ output, reports, newFindings: result.unexpected.length, resolved: result.resolved.length, errors: summary.errors }, null, 2));
  return !summary.errors.length && !result.unexpected.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const output = process.env.AUDIT_OUTPUT_DIR ?? mkdtempSync(join(tmpdir(), 'dependency-audit-results-'));
    if (!runAudit(root, output)) process.exitCode = 1;
  } catch (error) {
    console.error(`Dependency audit failed: ${error.message}`);
    process.exitCode = 1;
  }
}
