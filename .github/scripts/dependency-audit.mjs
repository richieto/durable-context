import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, realpathSync, accessSync, constants } from 'node:fs';
import { resolve, dirname, join, isAbsolute, posix, delimiter, relative, sep, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const severityRank = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const fingerprint = (f) => JSON.stringify([f.tree, f.mode, f.package, f.advisories, f.nodes]);
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const ensure = (condition, message) => { if (!condition) throw new Error(message); };

export function parseAudit({ status, stdout, error, signal }) {
  ensure(!error && !signal, `npm audit did not complete: ${error?.message ?? signal}`);
  ensure(status === 0 || status === 1, `npm audit exited ${status}`);
  const report = JSON.parse(stdout);
  ensure(!report.error, `npm audit error: ${report.error?.code ?? report.error?.message}`);
  ensure(report.metadata?.vulnerabilities && report.vulnerabilities && typeof report.vulnerabilities === 'object' && !Array.isArray(report.vulnerabilities), 'Invalid npm audit report');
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

export function findingsFrom(report, tree, mode, packages) {
  const findings = [];
  for (const [name, record] of Object.entries(report.vulnerabilities)) {
    ensure(Object.hasOwn(severityRank, record.severity), `Unknown severity for ${name}`);
    ensure(Array.isArray(record.nodes) && record.nodes.length && Array.isArray(record.via) && record.via.length, `Missing advisory/path data for ${name}`);
    // npm reports advisories and affected instances as separate package-wide
    // lists. Preserve that aggregate; do not invent advisory/path pairings or
    // attribute an indirect edge to a particular instance without evidence.
    let severity = record.severity;
    const advisories = record.via.map((via) => {
      if (typeof via === 'string') return { dependency: via };
      const url = via?.url ?? (Number.isInteger(via?.source) ? `npm:${via.source}` : null);
      ensure(url && typeof via.range === 'string' && Object.hasOwn(severityRank, via.severity), `Invalid advisory for ${name}`);
      if (severityRank[via.severity] > severityRank[severity]) severity = via.severity;
      return { url, range: via.range, severity: via.severity };
    }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const nodes = record.nodes.map((path) => {
      const parts = typeof path === 'string' ? path.split('/') : [];
      ensure(parts.length && !isAbsolute(path) && !path.includes('\\') && !/^[a-z]:/i.test(path) && parts.every((part) => part && part !== '.' && part !== '..'), `Invalid dependency path for ${name}`);
      const locked = packages?.[path];
      ensure(locked && typeof locked === 'object', `Audit path missing from lockfile: ${path}`);
      const version = locked.version ?? (locked.link ? packages[locked.resolved]?.version : null) ?? null;
      return { path, version };
    }).sort((a, b) => a.path.localeCompare(b.path));
    findings.push({ tree, mode, package: name, advisories, nodes, severity });
  }
  return findings;
}

export function productionPaths(packages) {
  const reached = new Set(), queue = [];
  const visit = (path) => {
    if (reached.has(path)) return;
    const node = packages[path];
    ensure(node, `Missing production lock node: ${path}`);
    reached.add(path);
    if (node.link) {
      const target = posix.normalize(node.resolved);
      ensure(!posix.isAbsolute(target) && !target.split('/').includes('..'), `External production workspace link: ${path}`);
      visit(target);
    } else queue.push(path);
  };
  const dependency = (from, name) => {
    let directory = from;
    while (true) {
      if (posix.basename(directory) !== 'node_modules') {
        const path = posix.join(directory, 'node_modules', name);
        if (Object.hasOwn(packages, path)) return path;
      }
      if (!directory || directory === '.') return null;
      const parent = posix.dirname(directory); directory = parent === '.' ? '' : parent;
    }
  };
  // Each project/workspace is a production entry point. Follow declared edges,
  // not npm's cached dev/optional flags, which can be stale after lock merges.
  for (const path of Object.keys(packages)) if (!path.split('/').includes('node_modules')) visit(path);
  for (let index = 0; index < queue.length; index++) {
    const path = queue[index], node = packages[path];
    for (const name of Object.keys({ ...node.dependencies, ...node.optionalDependencies })) {
      const target = dependency(path, name);
      if (target) visit(target);
      else ensure(Object.hasOwn(node.optionalDependencies ?? {}, name), `Missing required production dependency ${name} from ${path || 'root'}`);
    }
    // Existing legacy-peer policy may intentionally leave peers uninstalled.
    // Any peer actually present is reachable, regardless of its cached flags.
    for (const name of Object.keys(node.peerDependencies ?? {})) {
      const target = dependency(path, name); if (target) visit(target);
    }
  }
  return reached;
}

export function evaluateFindings(findings, known, completedReports = []) {
  const baseline = new Map();
  for (const entry of known) {
    ensure(entry.mode === 'full' && !entry.productionReachable && severityRank[entry.severity] <= severityRank.moderate, 'Baselines may only record low/moderate development-tool findings');
    for (const key of ['tree', 'package']) ensure(typeof entry[key] === 'string' && entry[key].length && !entry[key].includes('*'), 'Baseline entries must use exact paths and advisories');
    ensure(Array.isArray(entry.advisories) && entry.advisories.length && Array.isArray(entry.nodes) && entry.nodes.length, 'Baseline entries require exact package aggregates');
    for (const advisory of entry.advisories) ensure((typeof advisory.dependency === 'string' && advisory.dependency.length && !advisory.dependency.includes('*')) || (typeof advisory.url === 'string' && advisory.url.length && !advisory.url.includes('*') && typeof advisory.range === 'string' && Object.hasOwn(severityRank, advisory.severity)), 'Baseline entries require exact advisories');
    for (const node of entry.nodes) ensure(typeof node.path === 'string' && node.path.length && !node.path.includes('*') && (node.version === null || typeof node.version === 'string'), 'Baseline entries require exact locked paths and versions');
    ensure(!baseline.has(fingerprint(entry)), 'Duplicate baseline finding');
    baseline.set(fingerprint(entry), entry);
  }
  const unexpected = findings.filter((finding) => {
    const previous = baseline.get(fingerprint(finding));
    return finding.mode === 'production' || finding.productionReachable || severityRank[finding.severity] >= severityRank.high || !previous || severityRank[finding.severity] > severityRank[previous.severity];
  });
  const active = new Set(findings.map((finding) => JSON.stringify([finding.tree, finding.mode, finding.package])));
  const completed = new Set(completedReports.map((report) => JSON.stringify([report.tree, report.mode])));
  return { unexpected, resolved: known.filter((entry) => completed.has(JSON.stringify([entry.tree, entry.mode])) && !active.has(JSON.stringify([entry.tree, entry.mode, entry.package]))) };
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

export function manifestPathForLock(file, entry) {
  return posix.join(posix.dirname(file), entry, 'package.json');
}

export function npmInvocation(platform = process.platform, launcher) {
  if (process.env.AUDIT_NPM_CLI && launcher === undefined) {
    const cli = process.env.AUDIT_NPM_CLI;
    ensure(isAbsolute(cli) && basename(cli) === 'npm-cli.js' && existsSync(cli), 'AUDIT_NPM_CLI must be an absolute npm-cli.js path');
    return { command: process.execPath, prefix: [cli] };
  }
  if (platform !== 'win32') return { command: 'npm', prefix: [] };
  const cmd = launcher ?? execFileSync('where.exe', ['npm.cmd'], { encoding: 'utf8', timeout: 10_000 }).trim().split(/\r?\n/)[0];
  const candidates = [join(dirname(cmd), 'node_modules/npm/bin/npm-cli.js'), resolve(dirname(cmd), '../npm/bin/npm-cli.js'), join(dirname(cmd), 'npm-cli.js')];
  const cli = candidates.find(existsSync);
  ensure(cli, 'Cannot locate the selected npm CLI next to its Windows launcher');
  // Invoke the selected JavaScript CLI through Node. Windows cannot exec a
  // .cmd shim directly; no shell or command-string interpolation is needed.
  return { command: process.execPath, prefix: [cli] };
}

function executeNpm(args, cwd) {
  const invocation = npmInvocation();
  return spawnSync(invocation.command, [...invocation.prefix, ...args], {
    cwd, encoding: 'utf8', timeout: args[0] === 'config' ? 15_000 : 120_000, maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
}

export function workspaceManifestsFor(root, manifest) {
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
  if (!patterns?.length) return [];
  let cli;
  if (process.platform === 'win32' || process.env.AUDIT_NPM_CLI) cli = npmInvocation().prefix[0];
  else {
    const selected = (process.env.PATH ?? '').split(delimiter).map((directory) => join(directory, 'npm')).find((file) => {
      try { accessSync(file, constants.X_OK); return true; } catch { return false; }
    });
    ensure(selected, 'Cannot locate the selected npm for workspace discovery');
    cli = realpathSync(selected);
    ensure(basename(cli) === 'npm-cli.js', 'Workspace discovery requires the selected npm JavaScript CLI');
  }
  // Use npm's own workspace glob/membership semantics from the selected pin.
  // This reads manifests only, without loading project code or installing it.
  const script = `const {createRequire}=require('node:module'); const fs=require('node:fs'); const path=require('node:path'); const loaded=createRequire(process.argv[1])('@npmcli/map-workspaces'); const map=loaded.default??loaded; const root=process.argv[2]; map({cwd:root,pkg:JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))}).then(result=>process.stdout.write(JSON.stringify([...result.values()]))).catch(error=>{console.error(error.message);process.exitCode=1;});`;
  const paths = JSON.parse(execFileSync(process.execPath, ['-e', script, cli, root], { encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024 }));
  return paths.map((directory) => posix.join(relative(root, directory).split(sep).join('/'), 'package.json')).sort();
}

export function verifyNpmScope(config) {
  ensure(Array.isArray(config.workspace) && config.workspace.length === 0 && config.workspaces == null, 'npm workspace/workspaces filtering must be unset for a complete audit');
}

export function verifyLockManifest(manifest, locked, label) {
  ensure(locked && typeof locked === 'object', `Missing lockfile manifest snapshot: ${label}`);
  ensure(JSON.stringify(manifest.workspaces ?? []) === JSON.stringify(locked.workspaces ?? []), `Stale lockfile workspaces: ${label}`);
  for (const type of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const entries = (value) => Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b));
    ensure(JSON.stringify(entries(manifest[type])) === JSON.stringify(entries(locked[type])), `Stale lockfile ${type}: ${label}`);
  }
}

export function runAudit(root, output, npm = executeNpm) {
  mkdirSync(output, { recursive: true });
  let baseline = { knownFindings: [], tracker: 'Baseline validation incomplete' };
  let baselineValid = false;
  let dependencyFree = false;
  const before = new Map(), reports = [], findings = [];
  const summary = { checkedAt: new Date().toISOString(), dependencyFree, reports, findings, errors: [] };
  const error = (label, cause) => summary.errors.push(`${label}: ${cause.message}`);
  const scopes = new Map();
  const scope = (directory) => {
    if (!scopes.has(directory)) {
      const raw = npm(['config', 'list', '--json'], directory);
      // Do not persist or print the complete npm configuration: it can contain
      // registry credentials. Retain only a generic scope error if rejected.
      ensure(raw.status === 0 && !raw.error && !raw.signal, 'Cannot verify effective npm workspace scope');
      verifyNpmScope(JSON.parse(raw.stdout));
      const manifest = json(join(directory, 'package.json'));
      const workspaces = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
      scopes.set(directory, workspaces?.length ? ['--workspaces=true', '--include-workspace-root=true'] : ['--workspaces=false']);
    }
    return scopes.get(directory);
  };
  const audit = (name, directory, mode, tooling = false) => {
    try {
      const raw = npm(['audit', '--package-lock-only', '--json', '--include=prod', '--include=optional', '--include=peer', ...(mode === 'production' ? ['--omit=dev'] : ['--include=dev']), '--offline=false', '--registry=https://registry.npmjs.org/', '--scope=', ...scope(directory)], directory);
      writeFileSync(join(output, `${name}-${mode}.json`), raw.stdout || '{}');
      const report = parseAudit(raw);
      const packages = json(join(directory, 'package-lock.json')).packages;
      const parsed = findingsFrom(report, name, mode, packages);
      if (!tooling && parsed.length) {
        const reachable = productionPaths(packages);
        for (const finding of parsed) if (finding.nodes.some((node) => reachable.has(node.path))) finding.productionReachable = true;
      }
      findings.push(...parsed);
      reports.push({ tree: name, mode, counts: report.metadata.vulnerabilities });
    } catch (cause) { error(`${name}/${mode}`, cause); }
  };
  try {
    const config = json(join(root, '.github/dependency-audit.json'));
    const reviewed = json(join(root, '.github/dependency-audit-baseline.json'));
    ensure(reviewed && reviewed.schemaVersion === 1 && Array.isArray(reviewed.knownFindings) && typeof reviewed.tracker === 'string' && reviewed.tracker.length, 'Invalid reviewed baseline');
    evaluateFindings([], reviewed.knownFindings); // Validate before producing any audit results.
    baseline = reviewed; baselineValid = true;
    ensure(typeof config.npmVersion === 'string' && /^\d+\.\d+\.\d+$/.test(config.npmVersion), 'An exact reviewed npmVersion is required');
    const version = npm(['--version'], root);
    ensure(version.status === 0 && !version.error && !version.signal && version.stdout.trim() === config.npmVersion, `Expected npm ${config.npmVersion}; select that pin or set AUDIT_NPM_CLI to its absolute npm-cli.js path`);
    summary.npmVersion = config.npmVersion;
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'package.json', '**/package.json', 'package-lock.json', '**/package-lock.json'], { cwd: root, encoding: 'utf8' }).split('\0').filter((file) => file && existsSync(join(root, file)));
    const unique = [...new Set(files)];
    const manifests = unique.filter((file) => file.endsWith('package.json')).map((path) => ({ path, manifest: json(join(root, path)) }));
    const locks = unique.filter((file) => file.endsWith('package-lock.json'));
    const workspaceManifests = [];
    for (const file of locks) {
      before.set(file, hash(join(root, file)));
      const owner = manifests.find((manifest) => manifest.path === manifestPathForLock(file, ''));
      const activeWorkspaces = owner ? workspaceManifestsFor(join(root, dirname(file)), owner.manifest).map((path) => posix.join(posix.dirname(file), path)) : [];
      const packages = json(join(root, file)).packages;
      ensure(packages && typeof packages === 'object' && !Array.isArray(packages), `Invalid lockfile packages: ${file}`);
      ensure(Object.hasOwn(packages, ''), `Missing lockfile root manifest snapshot: ${file}`);
      for (const [entry, locked] of Object.entries(packages)) {
        if (entry.split('/').includes('node_modules')) continue;
        const path = manifestPathForLock(file, entry);
        const declared = manifests.find((manifest) => manifest.path === path);
        if (declared) verifyLockManifest(declared.manifest, locked, `${file} -> ${path}`);
        if (entry && activeWorkspaces.includes(path)) workspaceManifests.push(path);
      }
    }
    const coverage = verifyCoverage(config, manifests, locks, workspaceManifests);
    dependencyFree = coverage.dependencyFree;
    summary.dependencyFree = dependencyFree;
    if (!dependencyFree) {
      for (const tree of config.trees) {
        const directory = resolve(root, tree.directory);
        try {
          // npm's own graph/semver/workspace validation catches missing nodes and
          // mismatched versions that a matching manifest snapshot alone cannot.
          // Dry-run leaves node_modules untouched; scripts are explicitly off.
          const check = npm(['ci', '--dry-run', '--ignore-scripts', '--no-audit', '--no-fund', '--json', '--include=prod', '--include=dev', '--include=optional', '--include=peer', ...(tree.directory === 'functions' ? ['--legacy-peer-deps=false'] : []), '--offline=false', '--registry=https://registry.npmjs.org/', '--scope=', ...scope(directory)], directory);
          writeFileSync(join(output, `${tree.name}-graph-check.log`), `${check.stdout ?? ''}${check.stderr ?? ''}`);
          ensure(check.status === 0 && !check.error && !check.signal, `Lock graph validation failed (${check.status}); see ${tree.name}-graph-check.log`);
        } catch (cause) { error(`${tree.name}/graph`, cause); continue; }
        audit(tree.name, directory, 'full');
        audit(tree.name, directory, 'production');
      }
    }
    if (config.deploymentCli) {
      let directory;
      try {
        const version = cliVersionFrom(readFileSync(join(root, config.deploymentCli.workflow), 'utf8'));
        directory = mkdtempSync(join(tmpdir(), 'deployment-cli-audit-'));
        writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'deployment-cli-audit', private: true, dependencies: { 'firebase-tools': version } }));
        const install = npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--offline=false', '--registry=https://registry.npmjs.org/', '--scope=', ...scope(directory)], directory);
        writeFileSync(join(output, 'deployment-cli-install.log'), `${install.stdout ?? ''}${install.stderr ?? ''}`);
        ensure(install.status === 0 && !install.error && !install.signal, `Pinned deployment CLI inspection install failed (${install.status})`);
        summary.deploymentCliVersion = version;
        audit('deployment-cli', directory, 'full', true);
      } catch (cause) { error('deployment-cli/setup', cause); }
      finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
    }
  } catch (cause) { error('setup/coverage', cause); }
  for (const [file, digest] of before) {
    try { ensure(hash(join(root, file)) === digest, `Audit mutated lockfile: ${file}`); }
    catch (cause) { error('lock integrity', cause); }
  }
  const result = baselineValid ? evaluateFindings(findings, baseline.knownFindings, reports) : { unexpected: [], resolved: [] };
  Object.assign(summary, result);
  writeFileSync(join(output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const lines = ['## Dependency security audit', '', '| Tree | Mode | Total | High/critical |', '| --- | --- | ---: | ---: |', ...reports.map((r) => `| ${r.tree} | ${r.mode} | ${r.counts.total} | ${r.counts.high + r.counts.critical} |`), '', `New/escalated findings: **${result.unexpected.length}**. Resolved baseline entries in completed audits: **${result.resolved.length}**. Audit errors: **${summary.errors.length}**.`, '', `Known exact advisory/path exceptions: ${baseline.tracker}.`, dependencyFree ? 'No external npm dependencies are declared; lockfile audit is not applicable.' : '', ...summary.errors.map((message) => `- Audit error: ${message.replaceAll('\n', ' ')}`), ...result.unexpected.map((f) => `- ${f.productionReachable ? 'production-reachable ' : ''}${f.severity}: ${f.tree}/${f.mode} ${f.package} ${JSON.stringify(f.advisories)} (${f.nodes.map((node) => `${node.path}@${node.version ?? 'workspace'}`).join(', ')})`), ''];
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
