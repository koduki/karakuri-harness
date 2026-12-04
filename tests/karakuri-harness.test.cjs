'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const HARNESS_ROOT = path.resolve(__dirname, '..');
const CORE_ROOT = path.join(HARNESS_ROOT, 'core');
const KARAKURI_CLI = path.join(HARNESS_ROOT, 'bin', 'karakuri.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepoSync(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Karakuri Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
}

test('karakuri.mjs CLI lifecycle: init, verify, status, idempotent sync, overlay preservation, stale cleanup, and tamper detection', async () => {
  const { initRepo, syncRepo, verifyRepo, getStatus } = await import('../bin/karakuri.mjs');
  const tmpRepo = makeTempDir('karakuri-lifecycle-');

  try {
    // 1) init scaffolds Core + Overlay + .gitignore + deterministic lockfile
    const initRes = initRepo({
      target: tmpRepo,
      name: 'DemoApp',
      repo: 'koduki/demo-app',
      branch: 'main',
      sourceRef: 'v0.1.0',
    });
    assert.equal(initRes.action, 'init');
    assert.ok(initRes.installedCoreCount >= 15);
    assert.equal(initRes.gitignoreUpdated, true);
    assert.ok(fs.existsSync(path.join(tmpRepo, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(tmpRepo, '.agents', 'ship.config.json')));
    assert.ok(fs.existsSync(path.join(tmpRepo, '.agents', 'karakuri.lock.json')));
    assert.ok(fs.existsSync(path.join(tmpRepo, 'scripts', 'guards', 'repo-guards.mjs')));
    assert.ok(fs.existsSync(path.join(tmpRepo, '.github', 'workflows', 'harness-and-triage.yml')));

    const giText = fs.readFileSync(path.join(tmpRepo, '.gitignore'), 'utf8');
    assert.match(giText, /^\.ship\/$/m);

    // 2) verify & strictUpstream pass cleanly
    const v1 = verifyRepo({ target: tmpRepo, strictUpstream: true });
    assert.equal(v1.passed, true, JSON.stringify(v1.errors));
    assert.equal(v1.version, '0.2.1');
    assert.equal(v1.sourceRef, 'v0.1.0');

    // 3) status reports clean integrity & overlay presence
    const status1 = getStatus({ target: tmpRepo });
    assert.equal(status1.installed, true);
    assert.equal(status1.integrityPassed, true);
    assert.equal(status1.upstreamInSync, true);
    assert.equal(status1.overlay.agentsMd, true);
    assert.equal(status1.overlay.repoGuards, true);

    // 4) Customize Overlay files and verify repeated sync is 0-diff and preserves Overlay
    const customAgents = '# Custom AGENTS.md\nKept across sync.\n';
    fs.writeFileSync(path.join(tmpRepo, 'AGENTS.md'), customAgents, 'utf8');
    const customRepoGuard = 'export function runRepoGuards() {}\n// preserved\n';
    fs.writeFileSync(path.join(tmpRepo, 'scripts', 'guards', 'repo-guards.mjs'), customRepoGuard, 'utf8');

    const checkClean = syncRepo({ target: tmpRepo, check: true });
    assert.equal(checkClean.inSync, true);
    assert.equal(checkClean.needsUpdate, false);

    // Run CLI sync --check (exit 0)
    const { stdout: cliStatusOut } = await execFileAsync(process.execPath, [KARAKURI_CLI, 'status', '--target', tmpRepo]);
    assert.equal(JSON.parse(cliStatusOut).upstreamInSync, true);

    // 5) Tamper with a locked Core file -> verify fails & karakuri-core-integrity guard flags it
    const coreStateAbs = path.join(tmpRepo, '.agents', 'skills', 'ship', 'scripts', 'state.mjs');
    fs.appendFileSync(coreStateAbs, '\n// tampered locally\n', 'utf8');

    const vTampered = verifyRepo({ target: tmpRepo, strictUpstream: false });
    assert.equal(vTampered.passed, false);
    assert.ok(vTampered.errors.some((e) => e.file.endsWith('state.mjs')));

    const { runGuards } = await import(path.join(tmpRepo, 'scripts', 'guards', 'run-all-guards.mjs'));
    const guardTampered = await runGuards(tmpRepo, { changedOnly: false });
    assert.equal(guardTampered.passed, false);
    assert.ok(
      guardTampered.violations.some((v) => v.ruleId === 'karakuri-core-integrity' && v.file.endsWith('state.mjs')),
    );

    // CLI sync --check exits non-zero when Core drifted
    await assert.rejects(
      () => execFileAsync(process.execPath, [KARAKURI_CLI, 'sync', '--target', tmpRepo, '--check']),
    );

    // 6) Inject a stale file entry into karakuri.lock.json and create that stale file -> sync cleans it up & restores tampered Core
    const lockAbs = path.join(tmpRepo, '.agents', 'karakuri.lock.json');
    const lockObj = JSON.parse(fs.readFileSync(lockAbs, 'utf8'));
    const staleRel = '.agents/skills/ship/scripts/obsolete-helper.mjs';
    fs.writeFileSync(path.join(tmpRepo, staleRel), '// obsolete\n', 'utf8');
    lockObj.files[staleRel] = { sha256: 'deadbeef', mode: '0644' };
    fs.writeFileSync(lockAbs, JSON.stringify(lockObj, null, 2) + '\n', 'utf8');

    const synced = syncRepo({ target: tmpRepo, sourceRef: 'v0.1.0' });
    assert.equal(synced.needsUpdate, true);
    assert.ok(synced.updated.includes('.agents/skills/ship/scripts/state.mjs'));
    assert.ok(synced.removed.includes(staleRel));
    assert.equal(fs.existsSync(path.join(tmpRepo, staleRel)), false);

    // Overlay customizations must remain untouched!
    assert.equal(fs.readFileSync(path.join(tmpRepo, 'AGENTS.md'), 'utf8'), customAgents);
    assert.equal(fs.readFileSync(path.join(tmpRepo, 'scripts', 'guards', 'repo-guards.mjs'), 'utf8'), customRepoGuard);
    assert.equal(verifyRepo({ target: tmpRepo, strictUpstream: true }).passed, true);

    // 7) Live run-all-guards passes cleanly on freshly initialized & synced repo
    const cleanGuards = await runGuards(tmpRepo, { changedOnly: false });
    assert.equal(cleanGuards.passed, true, JSON.stringify(cleanGuards.violations, null, 2));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('core-guards + run-all-guards block suppressions, skips, secrets, weak oracles, invalid config regexes, and execute repo-guards plugin dynamically', async () => {
  const { runGuards } = await import('../core/scripts/guards/run-all-guards.mjs');
  const { runCoreGuards } = await import('../core/scripts/guards/core-guards.mjs');

  // 1) All 6 core subagent definitions pass custom-subagent-frontmatter cleanly
  const liveAgentsDir = path.join(CORE_ROOT, '.agents', 'agents');
  const liveAgentFiles = fs.readdirSync(liveAgentsDir).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(liveAgentFiles, [
    'oracle-test-author.md',
    'ship-architect.md',
    'ship-implementer.md',
    'ship-recon.md',
    'ship-reviewer.md',
    'ship-verifier.md',
  ]);
  const coreReport = runCoreGuards(CORE_ROOT, { changedOnly: false });
  assert.equal(coreReport.passed, true, JSON.stringify(coreReport.violations, null, 2));

  // 2) Synthetic repo with core violations + custom repo-guards.mjs plugin A vs plugin B (no module cache poisoning)
  const tmpA = makeTempDir('karakuri-guards-a-');
  const tmpB = makeTempDir('karakuri-guards-b-');
  try {
    const write = (root, rel, content) => {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(tmpA, 'src/index.ts', '// eslint-disable-next-line\nexport const x = 1;\n');
    write(tmpA, 'tests/bad.test.cjs', 'test.skip("weakened", () => {});\n');
    write(tmpA, 'tests/oracle/empty.oracle.test.cjs', 'const test = require("node:test"); test("no ac or assert", () => {});\n');
    write(tmpA, 'src/leak.js', `const tok = '${'ghp_' + '1234567890abcdefghijklmno'}';\n`);
    write(tmpA, 'release.keystore', 'dummy');
    write(tmpA, '.agents/ship.config.json', JSON.stringify({
      boundaries: { protectedPatterns: ['[unclosed-regex'] },
    }));
    write(tmpA, '.agents/agents/bad-tool.md', [
      '---',
      'name: bad-tool',
      'description: Agent with unmapped tool',
      'tools:',
      '  - view_file',
      '  - read_file_typo',
      'subagent: true',
      'model: flash',
      'commandExecutionPolicy: sandbox',
      '---',
      '# Prompt',
    ].join('\n'));
    write(tmpA, '.agents/agents/ship-reviewer.md', [
      '---',
      'name: ship-reviewer',
      'description: Read-only reviewer with forbidden write tool',
      'tools: [view_file, write_to_file]',
      'subagent: true',
      'model: pro',
      'commandExecutionPolicy: sandbox',
      '---',
      '# Prompt',
    ].join('\n'));
    write(tmpA, 'scripts/guards/repo-guards.mjs', `
      export function runRepoGuards({ files, addViolation }) {
        if (files.includes('src/index.ts')) {
          addViolation('plugin-a-rule', 'src/index.ts', 1, 'Triggered plugin A', 'Fix plugin A');
        }
      }
    `);

    const repA = runGuards(tmpA, { changedOnly: false });
    assert.equal(repA instanceof Promise, false);
    assert.equal(repA.passed, false);
    const idsA = new Set(repA.violations.map((v) => v.ruleId));
    for (const expected of [
      'no-lint-or-type-bypass',
      'no-test-skip-or-ignore',
      'oracle-test-integrity',
      'no-secret-or-keystore-commit',
      'agents-config-json-validity',
      'custom-subagent-frontmatter',
      'plugin-a-rule',
    ]) {
      assert.ok(idsA.has(expected), `Expected ${expected}, got: ${Array.from(idsA).join(', ')}`);
    }

    write(tmpB, 'src/index.ts', 'export const y = 2;\n');
    write(tmpB, 'scripts/guards/repo-guards.mjs', `
      export function runRepoGuards({ addViolation }) {
        addViolation('plugin-b-rule', 'src/index.ts', 1, 'Triggered plugin B', 'Fix plugin B');
      }
    `);
    const repB = runGuards(tmpB, { changedOnly: false });
    assert.equal(repB instanceof Promise, false);
    assert.equal(repB.passed, false);
    const idsB = new Set(repB.violations.map((v) => v.ruleId));
    assert.ok(idsB.has('plugin-b-rule'));
    assert.equal(idsB.has('plugin-a-rule'), false);
  } finally {
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('guard-boundaries and check-staged-boundaries enforce Clean-Room Oracle isolation, always-on secret locks, S2 unlocks, C100/R100, and git pre-commit', async () => {
  const { evaluateBoundaryWrite } = await import('../core/.agents/skills/ship/scripts/guard-boundaries.mjs');
  const { parseNameStatusOutput, evaluateStagedEntries } = await import(
    '../core/.agents/skills/ship/scripts/check-staged-boundaries.mjs'
  );
  const { initRepo } = await import('../bin/karakuri.mjs');

  const config = {
    boundaries: {
      neverUnlockablePatterns: [], // Even if empty in config, DEFAULT_NEVER_UNLOCKABLE must stay enforced!
      protectedPatterns: [
        '(^|/)\\.github/workflows/',
        '(^|/)scripts/guards/',
        '(^|/)\\.agents/ship\\.config\\.json$',
        '(^|/)\\.agents/karakuri\\.lock\\.json$',
        '(^|/)\\.agents/agents/',
      ],
      contractPatterns: ['(^|/)spec\\.md$', '(^|/)docs/specs/[^/]+/spec\\.md$'],
      oraclePatterns: ['(^|/)tests/oracle/', '\\.oracle\\.test\\.cjs$', 'OracleTest\\.(?:java|kt)$'],
    },
  };

  assert.equal(evaluateBoundaryWrite('/repo/.github/workflows/ci.yml', { config }).decision, 'deny');
  assert.equal(evaluateBoundaryWrite('/repo/.agents/karakuri.lock.json', { config }).decision, 'deny');
  assert.equal(
    evaluateBoundaryWrite('/repo/.agents/ship.config.json', {
      config,
      allowedProtectedPaths: ['.agents/ship.config.json'],
    }).decision,
    'allow',
  );

  // Secrets & signing files remain NEVER unlockable even with empty config array and allowedProtectedPaths
  assert.equal(
    evaluateBoundaryWrite('/repo/.env.production', {
      config,
      allowedProtectedPaths: ['.env.production'],
      overrideEnv: true, // note: guard-boundaries denies neverUnlockable BEFORE checking overrideEnv!
    }).decision,
    'deny',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/release.keystore', {
      config,
      allowedProtectedPaths: ['release.keystore'],
    }).decision,
    'deny',
  );

  // Two-way Clean-Room Oracle Isolation
  assert.equal(
    evaluateBoundaryWrite('/repo/tests/oracle/feature.oracle.test.cjs', {
      config,
      currentState: 'S3a_ORACLE_TEST_GEN',
      contractLocked: true,
      oracleLocked: false,
    }).decision,
    'allow',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/src/app.ts', {
      config,
      currentState: 'S3a_ORACLE_TEST_GEN',
      contractLocked: true,
      oracleLocked: false,
    }).decision,
    'deny',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/tests/oracle/feature.oracle.test.cjs', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
      oracleTestFiles: ['tests/oracle/feature.oracle.test.cjs'],
    }).decision,
    'deny',
  );
  assert.equal(
    evaluateBoundaryWrite('/repo/src/app.ts', {
      config,
      currentState: 'S3b_IMPL_WORKFLOW',
      contractLocked: true,
      oracleLocked: true,
    }).decision,
    'allow',
  );

  // C100 / R100 NUL parsing
  const copied = parseNameStatusOutput('C100\0src.js\0dst.js\0M\0.env\0', true);
  assert.equal(copied.length, 2);
  assert.equal(evaluateStagedEntries(copied, { hasActiveShipRun: false, config }).decision, 'deny');

  const activeLocked = {
    hasActiveShipRun: true,
    currentState: 'S3b_IMPL_WORKFLOW',
    contractLocked: true,
    oracleLocked: true,
    oracleTestFiles: ['tests/oracle/foo.oracle.test.cjs'],
    allowedProtectedPaths: [],
    config,
    overrideEnv: false,
  };
  const oracleRename = parseNameStatusOutput('R100\0tests/oracle/foo.oracle.test.cjs\0tests/foo.test.cjs\0', true);
  assert.equal(evaluateStagedEntries(oracleRename, activeLocked).decision, 'deny');

  // Real git repo + .githooks/pre-commit execution
  const tmpGit = makeTempDir('karakuri-git-hook-');
  try {
    initGitRepoSync(tmpGit);
    initRepo({ target: tmpGit, name: 'HookTest', repo: 'koduki/hook-test' });
    execFileSync('bash', ['scripts/install-git-hooks.sh'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init harness'], { cwd: tmpGit, stdio: 'ignore' });

    // Attempting to commit .env must be blocked by pre-commit hook
    fs.writeFileSync(path.join(tmpGit, '.env.local'), 'SECRET=1\n', 'utf8');
    execFileSync('git', ['add', '-f', '.env.local'], { cwd: tmpGit, stdio: 'ignore' });
    assert.throws(
      () => execFileSync('git', ['commit', '-m', 'bad secret'], { cwd: tmpGit, stdio: 'pipe' }),
    );
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }
});

test('guard-commands blocks built-in dangerous commands and config-driven commandGuards', async () => {
  const { evaluateCommand } = await import('../core/.agents/skills/ship/scripts/guard-commands.mjs');

  assert.equal(evaluateCommand('git commit -m "x" --no-verify').decision, 'deny');
  assert.equal(evaluateCommand('git push --force origin feat/x').decision, 'deny');
  assert.equal(evaluateCommand('git reset --hard HEAD~1').decision, 'deny');
  assert.equal(evaluateCommand('rm -rf /').decision, 'deny');
  assert.equal(evaluateCommand('gh auth token').decision, 'deny');
  assert.equal(evaluateCommand('node --test tests/karakuri-harness.test.cjs').decision, 'allow');

  const config = {
    commandGuards: [
      {
        id: 'no-stable-package-tamper',
        pattern: '\\badb\\s+uninstall\\s+dev\\.koduki\\.kucode(?:\\s|$)',
        reason: 'Stable package uninstall blocked by repo commandGuards.',
      },
    ],
  };
  const customDeny = evaluateCommand('adb uninstall dev.koduki.kucode', { config });
  assert.equal(customDeny.decision, 'deny');
  assert.match(customDeny.reason, /no-stable-package-tamper/);
  assert.equal(evaluateCommand('adb uninstall dev.koduki.kucode.debug', { config }).decision, 'allow');
});

test('state.mjs, session-init.mjs, and stop-driver.mjs enforce oracle/CI/Codex locks, post-merge fallback, and 2-strikes Cross-Pass Sweep', async () => {
  const stateMod = await import('../core/.agents/skills/ship/scripts/state.mjs');
  const stopMod = await import('../core/.agents/skills/ship/scripts/stop-driver.mjs');
  const sessionInitMod = await import('../core/.agents/skills/ship/scripts/session-init.mjs');

  const tmpRepo = makeTempDir('karakuri-state-');
  const stateCli = path.join(CORE_ROOT, '.agents', 'skills', 'ship', 'scripts', 'state.mjs');

  const runCli = async (args, extraEnv = {}) => {
    const env = { ...process.env, ...extraEnv };
    delete env.SHIP_STATE_FILE;
    delete env.KUCODE_SHIP_STATE_FILE;
    delete env.YAME_SHIP_STATE_FILE;
    if (!('SHIP_BRANCH' in extraEnv)) delete env.SHIP_BRANCH;
    delete env.KUCODE_SHIP_BRANCH;
    delete env.YAME_SHIP_BRANCH;
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [stateCli, ...args], { cwd: tmpRepo, env });
      return { ok: true, code: 0, stdout, stderr };
    } catch (err) {
      return { ok: false, code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
    }
  };

  try {
    initGitRepoSync(tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });

    const featAPath = path.join(tmpRepo, '.ship', 'runs', 'feat_alpha.json');
    stateMod.initRun(featAPath, 'Add living docs endpoint', { cwd: tmpRepo });
    assert.throws(() => stateMod.transitionState(featAPath, 'S3a_ORACLE_TEST_GEN'), /contractLocked=true/);

    stateMod.transitionState(featAPath, 'S2_CONTRACT_LOCK');
    assert.equal(stopMod.evaluateStop({ fullyIdle: true }, featAPath).decision, 'allow');

    const approved = stateMod.approveContract(featAPath, {
      specPath: 'docs/specs/alpha/spec.md',
      deployTarget: 'merge-only',
    });
    assert.equal(approved.currentState, 'S3a_ORACLE_TEST_GEN');
    assert.throws(() => stateMod.transitionState(featAPath, 'S3b_IMPL_WORKFLOW'), /oracle tests are authored and locked/);
    assert.throws(() => stateMod.lockOracle(featAPath, { files: [] }), /requires at least one oracle test file/);
    assert.throws(
      () => stateMod.lockOracle(featAPath, { files: ['tests/oracle/alpha.oracle.test.cjs'], preImplRedVerified: false }),
      /pre-implementation Red failure/,
    );

    const locked = stateMod.lockOracle(featAPath, {
      files: ['tests/oracle/alpha.oracle.test.cjs'],
      preImplRedVerified: true,
    });
    assert.equal(locked.currentState, 'S3b_IMPL_WORKFLOW');

    // SessionStart hook surfaces active state when SHIP_STATE_FILE points to featAPath
    const prevStateEnv = process.env.SHIP_STATE_FILE;
    process.env.SHIP_STATE_FILE = featAPath;
    try {
      const initOut = sessionInitMod.runSessionInit(tmpRepo);
      assert.equal(initOut.injectSteps.length, 1);
      assert.match(initOut.injectSteps[0].systemMessage.systemMessage, /S3b_IMPL_WORKFLOW/);
    } finally {
      if (prevStateEnv === undefined) delete process.env.SHIP_STATE_FILE;
      else process.env.SHIP_STATE_FILE = prevStateEnv;
    }

    // Stop hook stalls 3 times then escalates on 4th
    for (let i = 0; i < stopMod.MAX_STALLS_PER_STATE; i++) {
      assert.equal(stopMod.evaluateStop({ fullyIdle: true }, featAPath).decision, 'continue');
    }
    assert.equal(stopMod.evaluateStop({ fullyIdle: true }, featAPath).decision, 'allow');
    assert.equal(stateMod.loadState(featAPath).currentState, 'ESCALATED');

    // resumeRun enforces oracleStatus gate before S5
    assert.throws(() => stateMod.resumeRun(featAPath, { targetState: 'S5_PR_CI_HEAL_LOOP' }), /oracleStatus/);
    const resumed = stateMod.resumeRun(featAPath, { targetState: 'S3b_IMPL_WORKFLOW', resetRetries: 'all' });
    assert.equal(resumed.currentState, 'S3b_IMPL_WORKFLOW');

    // 2-strikes Cross-Pass Sweep inside state.mjs
    const f1 = stateMod.recordFinding(featAPath, 'security-boundary', 'first hit');
    assert.equal(f1.runOccurrences, 1);
    assert.equal(f1.triggerCrossPassSweep, false);
    const f2 = stateMod.recordFinding(featAPath, 'security-boundary', 'second hit');
    assert.equal(f2.runOccurrences, 2);
    assert.equal(f2.triggerCrossPassSweep, true);
    assert.equal(stateMod.loadState(featAPath).requiredCrossPassSweep.patternId, 'security-boundary');

    const summary = stateMod.summarizeFindings(featAPath);
    assert.equal(summary.totalInRun, 2);
    assert.equal(summary.repeatedCategories[0].patternId, 'security-boundary');

    const cleared = stateMod.clearCrossPassSweep(featAPath, 'Swept all routes');
    assert.equal(cleared.requiredCrossPassSweep, null);
    assert.equal(cleared.completedSweeps.length, 1);

    // Transition S3b -> S5 -> S6 -> post-merge fallback on main
    stateMod.transitionState(featAPath, 'S5_PR_CI_HEAL_LOOP', { prNumber: 12, oraclePassed: true });
    assert.throws(() => stateMod.transitionState(featAPath, 'S6_AUTO_MERGE_AND_DEPLOY'), /CI status is passed/);
    stateMod.transitionState(featAPath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true, codexPassed: true });

    const stRes = await runCli(['status']);
    assert.equal(stRes.ok, true, stRes.stderr);
    assert.equal(JSON.parse(stRes.stdout).statePath, featAPath);

    const tr7 = await runCli(['transition', 'S7_POST_DEPLOY_VERIFY']);
    assert.equal(tr7.ok, true, tr7.stderr);
    assert.equal(JSON.parse(tr7.stdout).currentState, 'S7_POST_DEPLOY_VERIFY');

    // Second active post-merge run triggers ambiguity error unless --branch or --state given
    const featBPath = path.join(tmpRepo, '.ship', 'runs', 'feat_beta.json');
    stateMod.initRun(featBPath, 'Feature Beta', { cwd: tmpRepo });
    stateMod.transitionState(featBPath, 'S2_CONTRACT_LOCK');
    stateMod.approveContract(featBPath, { specPath: 'docs/specs/beta/spec.md' });
    stateMod.lockOracle(featBPath, { files: ['tests/oracle/beta.oracle.test.cjs'], preImplRedVerified: true });
    stateMod.transitionState(featBPath, 'S5_PR_CI_HEAL_LOOP', { oraclePassed: true, prNumber: 13 });
    stateMod.transitionState(featBPath, 'S6_AUTO_MERGE_AND_DEPLOY', { ciPassed: true, codexPassed: true });

    const ambig = await runCli(['status']);
    assert.equal(ambig.ok, false);
    assert.match(JSON.parse(ambig.stderr).error, /Ambiguous/i);

    const byBranch = await runCli(['status', '--branch', 'feat/beta']);
    assert.equal(byBranch.ok, true, byBranch.stderr);
    assert.equal(JSON.parse(byBranch.stdout).state.goal, 'Feature Beta');

    const byEnv = await runCli(['transition', 'DONE'], { SHIP_BRANCH: 'feat/alpha' });
    assert.equal(byEnv.ok, true, byEnv.stderr);
    assert.equal(JSON.parse(byEnv.stdout).currentState, 'DONE');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('wait-pr-gates and run-codex-review handle Codex markers, runningGrace, not_configured, quota_limited, retries, headRefOid reset, and mergeConflict fail-fast', async () => {
  const { parseCodexReviewOutput } = await import('../core/.agents/skills/ship/scripts/run-codex-review.mjs');
  const {
    extractCodexFindings,
    evaluateGateVerdict,
    computeCodexDeadline,
    hasFreshCodexMention,
    runGhWithRetry,
    pollPr,
  } = await import('../core/.agents/skills/ship/scripts/wait-pr-gates.mjs');

  const localParsed = parseCodexReviewOutput('P1: Missing symlink check\nVerdict: patch is incorrect');
  assert.equal(localParsed.verdict, 'issues_found');
  assert.equal(localParsed.p1Count, 1);

  const sinceIso = '2026-12-01T00:00:00.000Z';
  const oldSha = '1111111111111111111111111111111111111111';
  const newSha = '2222222222222222222222222222222222222222';

  // unresolved flag triggers blocking_findings
  const unresolved = extractCodexFindings([], [], [
    {
      author: { login: 'chatgpt-codex-connector[bot]' },
      updatedAt: '2026-12-01T00:02:00.000Z',
      body: `Summary\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${newSha}","status":"completed","has_any_findings":true,"has_unresolved_findings":true}} -->`,
    },
  ], { sinceIso, headRefOid: newSha });
  assert.equal(unresolved.status, 'blocking_findings');
  assert.equal(evaluateGateVerdict({ ciPassed: true, codex: unresolved, timedOut: false }).nextAction, 'fix_codex_findings');

  // running state + grace extension
  const running = extractCodexFindings([], [], [
    {
      author: { login: 'chatgpt-codex-connector[bot]' },
      updatedAt: '2026-12-01T00:03:00.000Z',
      body: `Running\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${newSha}","status":"running"}} -->`,
    },
  ], { sinceIso, headRefOid: newSha });
  assert.equal(running.status, 'running');
  const grace = computeCodexDeadline({
    nowMs: 600_000,
    baseDeadlineMs: 600_000,
    startMs: 0,
    codex: running,
    runningGraceSeconds: 300,
    maxTotalTimeoutSeconds: 900,
    graceGranted: false,
  });
  assert.equal(grace.extended, true);
  assert.equal(grace.deadlineMs, 900_000);

  // not_configured & quota_limited fail closed
  const notCfg = extractCodexFindings([], [], [
    {
      author: { login: 'chatgpt-codex-connector[bot]' },
      createdAt: '2026-12-01T00:01:00.000Z',
      body: 'To use Codex here, create an environment for this repo.',
    },
  ], { sinceIso, headRefOid: newSha });
  assert.equal(notCfg.status, 'not_configured');
  assert.equal(evaluateGateVerdict({ ciPassed: true, codex: notCfg, timedOut: false }).nextAction, 'escalate_human');

  const quota = extractCodexFindings([], [], [
    { author: { login: 'chatgpt-codex-connector[bot]' }, body: 'usage limit exceeded' },
  ]);
  assert.equal(evaluateGateVerdict({ ciPassed: true, codex: quota, timedOut: false }).nextAction, 'escalate_human');

  // hasFreshCodexMention dedup
  assert.equal(
    hasFreshCodexMention([{ body: '@codex review', createdAt: '2026-12-01T00:01:00.000Z' }], { sinceIso }),
    true,
  );
  assert.equal(
    hasFreshCodexMention([{ body: '@codex review', createdAt: '2026-11-30T23:50:00.000Z' }], { sinceIso }),
    false,
  );

  // runGhWithRetry retries 403 rate limit, fails fast on 404
  let attempts = 0;
  const okRes = await runGhWithRetry(['pr', 'view', '1'], {
    maxRetries: 2,
    baseDelayMs: 5,
    runner: () => (++attempts < 2 ? (() => { throw new Error('HTTP 403: API rate limit already exceeded'); })() : 'ok'),
    sleepFn: async () => {},
  });
  assert.equal(okRes, 'ok');
  assert.equal(attempts, 2);

  await assert.rejects(() =>
    runGhWithRetry(['pr', 'view', '404'], {
      maxRetries: 2,
      baseDelayMs: 5,
      runner: () => { throw new Error('HTTP 404: Not Found'); },
      sleepFn: async () => {},
    }),
  );

  // pollPr mergeConflict fail-fast
  let sleeps = 0;
  const dirtyReport = await pollPr(5, {
    repo: 'koduki/chaldeas',
    pollSeconds: 15,
    nowFn: () => Date.parse(sinceIso),
    sleepFn: async () => { sleeps += 1; },
    logFn: () => {},
    ghRunner: (args) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('commits,headRefOid,url')) {
        return JSON.stringify({ url: 'https://github.com/koduki/chaldeas/pull/5', headRefOid: oldSha, commits: [] });
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify({
          url: 'https://github.com/koduki/chaldeas/pull/5',
          headRefOid: oldSha,
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
          statusCheckRollup: [],
          reviews: [],
          comments: [],
        });
      }
      return '[]';
    },
  });
  assert.equal(sleeps, 0);
  assert.equal(dirtyReport.mergeConflict, true);
  assert.equal(dirtyReport.nextAction, 'resolve_conflicts');
});

test('run-oracle-tests supports config-driven discovery and ci-log-compressor summarizes failures within budget', async () => {
  const { runOracleSuites } = await import('../core/scripts/guards/run-oracle-tests.mjs');
  const { compressCiLog, formatMarkdown } = await import('../core/scripts/guards/ci-log-compressor.mjs');

  const tmp = makeTempDir('karakuri-oracle-comp-');
  try {
    assert.equal(runOracleSuites(tmp, { requireNonEmpty: false }).passed, true);
    assert.equal(runOracleSuites(tmp, { requireNonEmpty: true }).passed, false);

    fs.mkdirSync(path.join(tmp, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests', 'oracle'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'server', 'src', 'test', 'java', 'chaldeas', 'oracle'), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, '.agents', 'ship.config.json'),
      JSON.stringify({
        oracleTesting: {
          discovery: {
            nodeDir: 'tests/oracle',
            pythonDir: 'tests/oracle',
            jvmDirs: [
              {
                dir: 'server/src/test/java/chaldeas/oracle',
                suffix: 'OracleTest.java',
                note: 'Java oracle tests run via ./gradlew :server:test',
              },
            ],
          },
        },
      }),
    );

    fs.writeFileSync(
      path.join(tmp, 'tests', 'oracle', 'sample.oracle.test.cjs'),
      "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('[AC-1] works', () => { assert.equal(2 + 2, 4); });\n",
    );
    fs.writeFileSync(
      path.join(tmp, 'server', 'src', 'test', 'java', 'chaldeas', 'oracle', 'SecurityOracleTest.java'),
      '// AC-2\nclass SecurityOracleTest { void t() { assertTrue(true); } }\n',
    );

    const res = runOracleSuites(tmp, { requireNonEmpty: true });
    assert.equal(res.passed, true);
    assert.equal(res.discovered.nodeFiles.length, 1);
    assert.equal(res.discovered.jvmFiles.length, 1);
    assert.match(res.jvmNote, /:server:test/);

    const rawWebLog = [
      ...Array.from({ length: 80 }, (_, i) => `2026-12-03T10:00:00Z Progress step ${i}`),
      '2026-12-03T10:01:00Z web/src/App.tsx(12,5): error TS2322: Type string is not assignable to number.',
      '2026-12-03T10:01:01Z ELIFECYCLE Command failed with exit code 2.',
    ].join('\n');
    const webReport = compressCiLog(rawWebLog);
    assert.equal(webReport.category, 'web_build');
    assert.ok(JSON.stringify(webReport).length <= 6000);
    assert.match(formatMarkdown(webReport), /web_build/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Composable Agent Overlays compose deterministically, verify sha256 + overlaySha256, detect drift, and protect agent-overlays', async () => {
  const { initRepo, syncRepo, verifyRepo, getStatus } = await import('../bin/karakuri.mjs');
  const { runGuards } = await import('../core/scripts/guards/run-all-guards.mjs');
  const { evaluateBoundaryWrite } = await import('../core/.agents/skills/ship/scripts/guard-boundaries.mjs');

  const tmp = makeTempDir('karakuri-agent-overlays-');
  try {
    const overlayRel = '.agents/agent-overlays/ship-architect.md';
    fs.mkdirSync(path.join(tmp, '.agents', 'agent-overlays'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, overlayRel),
      '## Domain Architecture Overlay\n- Enforce acyclic lock DAG across native bridge and session mutexes.\n',
      'utf8',
    );

    initRepo({
      target: tmp,
      name: 'OverlayApp',
      repo: 'koduki/overlay-app',
      sourceRef: 'v0.2.0',
    });

    const lockData = JSON.parse(fs.readFileSync(path.join(tmp, '.agents', 'karakuri.lock.json'), 'utf8'));
    const composedMeta = lockData.files['.agents/agents/ship-architect.md'];
    assert.equal(composedMeta.overlay, overlayRel);
    assert.match(composedMeta.overlaySha256, /^[0-9a-f]{64}$/);

    const composedContent = fs.readFileSync(path.join(tmp, '.agents', 'agents', 'ship-architect.md'), 'utf8');
    assert.match(composedContent, /acyclic lock DAG/);
    assert.match(composedContent, /<!-- karakuri-agent-overlay: \.agents\/agent-overlays\/ship-architect\.md -->/);
    assert.match(composedContent, /Domain Architecture Overlay/);

    const vStrict = verifyRepo({ target: tmp, strictUpstream: true });
    assert.equal(vStrict.passed, true, JSON.stringify(vStrict.errors));
    assert.equal(syncRepo({ target: tmp, check: true }).inSync, true);
    assert.deepEqual(getStatus({ target: tmp }).overlay.agentOverlays, [overlayRel]);
    assert.equal(runGuards(tmp, { changedOnly: false }).passed, true);

    assert.equal(evaluateBoundaryWrite(path.join(tmp, overlayRel)).decision, 'deny');

    // Drift: modify overlay without recomposing -> verify & guard detect overlaySha256 mismatch
    fs.appendFileSync(path.join(tmp, overlayRel), '- Enforce monotonic sessionGen fencing.\n', 'utf8');
    const vDrift = verifyRepo({ target: tmp, strictUpstream: false });
    assert.equal(vDrift.passed, false);
    assert.ok(vDrift.errors.some((e) => e.file === overlayRel && /overlaySha256 mismatch/.test(e.reason)));

    const guardDrift = runGuards(tmp, { changedOnly: false });
    assert.equal(guardDrift.passed, false);
    assert.ok(
      guardDrift.violations.some((v) => v.ruleId === 'karakuri-core-integrity' && v.file === overlayRel),
    );

    // Recompose via syncRepo -> updates composed file & lockfile cleanly
    const resync = syncRepo({ target: tmp });
    assert.equal(resync.needsUpdate, true);
    assert.ok(resync.updated.includes('.agents/agents/ship-architect.md'));
    assert.equal(resync.lockChanged, true);

    const recomposed = fs.readFileSync(path.join(tmp, '.agents', 'agents', 'ship-architect.md'), 'utf8');
    assert.match(recomposed, /sessionGen fencing/);
    assert.match(recomposed, /## Strict Rules/);
    assert.equal(verifyRepo({ target: tmp, strictUpstream: true }).passed, true);
    assert.equal(runGuards(tmp, { changedOnly: false }).passed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runGuards loads sibling repo-guards.mjs fallback synchronously and rejects async runRepoGuards', async () => {
  const hostTmp = makeTempDir('karakuri-sibling-host-');
  const targetTmp = makeTempDir('karakuri-sibling-target-');
  const asyncTmp = makeTempDir('karakuri-async-reject-');

  try {
    fs.mkdirSync(path.join(hostTmp, 'scripts', 'guards'), { recursive: true });
    fs.copyFileSync(
      path.join(HARNESS_ROOT, 'core', 'scripts', 'guards', 'core-guards.mjs'),
      path.join(hostTmp, 'scripts', 'guards', 'core-guards.mjs'),
    );
    fs.copyFileSync(
      path.join(HARNESS_ROOT, 'core', 'scripts', 'guards', 'run-all-guards.mjs'),
      path.join(hostTmp, 'scripts', 'guards', 'run-all-guards.mjs'),
    );
    fs.writeFileSync(
      path.join(hostTmp, 'scripts', 'guards', 'repo-guards.mjs'),
      `export function runRepoGuards({ files, addViolation }) {\n` +
        `  if (files.includes('app/Bad.kt')) addViolation('sibling-plugin-rule', 'app/Bad.kt', 1, 'Sibling fired', 'Fix');\n` +
        `}\n`,
      'utf8',
    );

    fs.mkdirSync(path.join(targetTmp, 'app'), { recursive: true });
    fs.writeFileSync(path.join(targetTmp, 'app', 'Bad.kt'), 'class Bad {}\n', 'utf8');

    const { runGuards: hostRunGuards } = await import(path.join(hostTmp, 'scripts', 'guards', 'run-all-guards.mjs'));
    const fallbackRes = hostRunGuards(targetTmp, { changedOnly: false, files: ['app/Bad.kt'] });
    assert.equal(fallbackRes instanceof Promise, false);
    assert.equal(fallbackRes.passed, false);
    assert.ok(fallbackRes.violations.some((v) => v.ruleId === 'sibling-plugin-rule'));

    const disabledFallbackRes = hostRunGuards(targetTmp, {
      changedOnly: false,
      files: ['app/Bad.kt'],
      useHostRepoGuards: false,
    });
    assert.equal(disabledFallbackRes.passed, true);

    fs.mkdirSync(path.join(asyncTmp, 'scripts', 'guards'), { recursive: true });
    fs.writeFileSync(
      path.join(asyncTmp, 'scripts', 'guards', 'repo-guards.mjs'),
      'export async function runRepoGuards() {}\n',
      'utf8',
    );
    const asyncRes = hostRunGuards(asyncTmp, { changedOnly: false, files: [] });
    assert.equal(asyncRes.passed, false);
    assert.ok(asyncRes.violations.some((v) => v.ruleId === 'repo-guards-load-error' && /synchronous/.test(v.detail)));
  } finally {
    fs.rmSync(hostTmp, { recursive: true, force: true });
    fs.rmSync(targetTmp, { recursive: true, force: true });
    fs.rmSync(asyncTmp, { recursive: true, force: true });
  }
});

test('ci-log-compressor distinguishes apk_elf_alignment, benign 16KB alignment -> gradle_test, valhalla_jdk_check, and gradle_compile', async () => {
  const { compressCiLog } = await import('../core/scripts/guards/ci-log-compressor.mjs');

  const elfFail = compressCiLog(
    'FAILED: libproot.so LOAD offset=0x1234 not 16KB aligned in android/app/release.apk\n',
  );
  assert.equal(elfFail.category, 'apk_elf_alignment');

  const benignElfWithUnitTestFail = compressCiLog([
    'OK 16KB LOAD alignment verified for libproot.so',
    'Execution failed for task :app:testDebugUnitTest',
    'AssertionError: expected sessionGen 2 but was 1 at android/app/src/test/SessionTest.kt:42',
  ].join('\n'));
  assert.equal(benignElfWithUnitTestFail.category, 'gradle_test');

  const valhallaFail = compressCiLog(
    'TARGET-02: Java classfile check failed: UnsupportedClassVersionError requires JDK 28\n',
  );
  assert.equal(valhallaFail.category, 'valhalla_jdk_check');

  const kotlinCompileFail = compressCiLog(
    'e: file:///repo/android/app/src/main/java/dev/koduki/MainActivity.kt:88:12 Unresolved reference: nonexistentSymbol\n',
  );
  assert.equal(kotlinCompileFail.category, 'gradle_compile');
});

test('run-oracle-tests exposes javaFiles/kotlinFiles aliases and falls back to host ship.config.json', async () => {
  const hostTmp = makeTempDir('karakuri-oracle-host-');
  const fixtureTmp = makeTempDir('karakuri-oracle-fixture-');

  try {
    fs.mkdirSync(path.join(hostTmp, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(hostTmp, 'scripts', 'guards'), { recursive: true });
    fs.copyFileSync(
      path.join(HARNESS_ROOT, 'core', 'scripts', 'guards', 'run-oracle-tests.mjs'),
      path.join(hostTmp, 'scripts', 'guards', 'run-oracle-tests.mjs'),
    );
    fs.writeFileSync(
      path.join(hostTmp, '.agents', 'ship.config.json'),
      JSON.stringify({
        oracleTesting: {
          discovery: {
            nodeDir: 'tests/oracle',
            jvmDirs: [
              {
                dir: 'compiler/src/test/java/yame/oracle',
                suffix: 'OracleTest.java',
                note: 'Java oracle suite runs with ./gradlew :compiler:test',
              },
              {
                dir: 'android/app/src/test/java/dev/koduki/kucode/oracle',
                suffix: 'OracleTest.kt',
                note: 'Kotlin oracle suite runs with ./gradlew :app:testDebugUnitTest',
              },
            ],
          },
        },
      }),
      'utf8',
    );

    fs.mkdirSync(path.join(fixtureTmp, 'compiler', 'src', 'test', 'java', 'yame', 'oracle'), { recursive: true });
    fs.mkdirSync(path.join(fixtureTmp, 'android', 'app', 'src', 'test', 'java', 'dev', 'koduki', 'kucode', 'oracle'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fixtureTmp, 'compiler', 'src', 'test', 'java', 'yame', 'oracle', 'TypeOracleTest.java'),
      'class TypeOracleTest {}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(fixtureTmp, 'android', 'app', 'src', 'test', 'java', 'dev', 'koduki', 'kucode', 'oracle', 'HostOracleTest.kt'),
      'class HostOracleTest {}\n',
      'utf8',
    );

    const { runOracleSuites: hostRunOracleSuites } = await import(
      path.join(hostTmp, 'scripts', 'guards', 'run-oracle-tests.mjs')
    );
    const rep = hostRunOracleSuites(fixtureTmp, { requireNonEmpty: true });
    assert.equal(rep.passed, true);
    assert.deepEqual(rep.discovered.javaFiles, ['compiler/src/test/java/yame/oracle/TypeOracleTest.java']);
    assert.deepEqual(rep.discovered.kotlinFiles, [
      'android/app/src/test/java/dev/koduki/kucode/oracle/HostOracleTest.kt',
    ]);
    assert.match(rep.javaNote, /:compiler:test/);
    assert.match(rep.kotlinNote, /:app:testDebugUnitTest/);
  } finally {
    fs.rmSync(hostTmp, { recursive: true, force: true });
    fs.rmSync(fixtureTmp, { recursive: true, force: true });
  }
});

test('syncRepo updates reusable-*.yml @sourceRef in harness-and-triage.yml while preserving custom workflow_run triggers', async () => {
  const { initRepo, syncRepo, getStatus } = await import('../bin/karakuri.mjs');
  const tmp = makeTempDir('karakuri-wf-sync-');

  try {
    initRepo({
      target: tmp,
      name: 'KuCode',
      repo: 'koduki/kucode',
      sourceRef: 'v0.1.0',
    });

    const wfPath = path.join(tmp, '.github', 'workflows', 'harness-and-triage.yml');
    const customWf = [
      'name: Harness Guards & CI Triage',
      'on:',
      '  pull_request:',
      '  push:',
      '    branches: [main]',
      '  workflow_run:',
      '    workflows: ["CI / CD"]',
      '    types: [completed]',
      'jobs:',
      '  harness:',
      '    uses: koduki/karakuri-harness/.github/workflows/reusable-harness.yml@v0.1.0',
      '  ci-failure-triage:',
      '    uses: koduki/karakuri-harness/.github/workflows/reusable-triage.yml@v0.1.0',
      '',
    ].join('\n');
    fs.writeFileSync(wfPath, customWf, 'utf8');

    const checkDry = syncRepo({ target: tmp, sourceRef: 'v0.2.1', check: true });
    assert.equal(checkDry.inSync, false);
    assert.equal(checkDry.workflowRefUpdated, true);
    // Dry run must not mutate workflow file
    assert.match(fs.readFileSync(wfPath, 'utf8'), /reusable-harness\.yml@v0\.1\.0/);

    const applied = syncRepo({ target: tmp, sourceRef: 'v0.2.1' });
    assert.equal(applied.needsUpdate, true);
    assert.equal(applied.workflowRefUpdated, true);

    const updatedWf = fs.readFileSync(wfPath, 'utf8');
    assert.match(updatedWf, /workflows: \["CI \/ CD"\]/);
    assert.match(updatedWf, /reusable-harness\.yml@v0\.2\.1/);
    assert.match(updatedWf, /reusable-triage\.yml@v0\.2\.1/);

    const checkAfter = syncRepo({ target: tmp, check: true });
    assert.equal(checkAfter.inSync, true);
    assert.equal(checkAfter.workflowRefUpdated, false);
    assert.equal(getStatus({ target: tmp }).upstreamDiff.workflowRefUpdated, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
