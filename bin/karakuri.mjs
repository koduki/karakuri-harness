#!/usr/bin/env node
/**
 * Karakuri Harness CLI & library (zero external dependencies, Node 22+).
 * Manages vendored Core synchronization, deterministic SHA-256 lock manifests,
 * Overlay scaffolding, and drift/tamper verification across downstream repos.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_ROOT = path.resolve(CLI_DIR, "..");
export const DEFAULT_CORE_DIR = path.join(HARNESS_ROOT, "core");
export const DEFAULT_TEMPLATES_DIR = path.join(HARNESS_ROOT, "templates");

function normalizeRel(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function readHarnessVersion() {
  const pkgPath = path.join(HARNESS_ROOT, "package.json");
  if (!fs.existsSync(pkgPath)) return "0.1.0";
  try {
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function getFileModeString(filePath) {
  const mode = fs.statSync(filePath).mode;
  return (mode & 0o111) !== 0 ? "0755" : "0644";
}

function resolveAgentOverlayRel(coreRel) {
  const match = normalizeRel(coreRel).match(/^\.agents\/agents\/([^/]+\.md)$/);
  return match ? `.agents/agent-overlays/${match[1]}` : null;
}

export function composeCoreFileBuffer(coreDir, targetDir, rel) {
  const coreAbs = path.join(coreDir, rel);
  const coreBuffer = fs.readFileSync(coreAbs);
  if (!targetDir) {
    return { buffer: coreBuffer, overlay: null, overlaySha256: null };
  }
  const overlayRel = resolveAgentOverlayRel(rel);
  if (!overlayRel) {
    return { buffer: coreBuffer, overlay: null, overlaySha256: null };
  }
  const overlayAbs = path.join(targetDir, overlayRel);
  if (!fs.existsSync(overlayAbs) || !fs.statSync(overlayAbs).isFile()) {
    return { buffer: coreBuffer, overlay: null, overlaySha256: null };
  }
  const overlaySha256 = sha256File(overlayAbs);
  const overlayBody = fs.readFileSync(overlayAbs, "utf8").replace(/^\s+/, "").replace(/\s+$/, "");
  if (!overlayBody) {
    return { buffer: coreBuffer, overlay: overlayRel, overlaySha256 };
  }
  const coreBody = coreBuffer.toString("utf8").replace(/\s+$/, "");
  const composed = `${coreBody}\n\n<!-- karakuri-agent-overlay: ${overlayRel} -->\n\n${overlayBody}\n`;
  return {
    buffer: Buffer.from(composed, "utf8"),
    overlay: overlayRel,
    overlaySha256,
  };
}

export function listCoreFiles(coreDir = DEFAULT_CORE_DIR) {
  const resolved = path.resolve(coreDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Core directory not found: ${resolved}`);
  }
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push(normalizeRel(path.relative(resolved, full)));
      }
    }
  }
  walk(resolved);
  return files.sort();
}

export function computeLockManifest(coreDir = DEFAULT_CORE_DIR, options = {}) {
  const resolved = path.resolve(coreDir);
  const targetDir = options.targetDir ? path.resolve(options.targetDir) : null;
  const files = {};
  for (const rel of listCoreFiles(resolved)) {
    const abs = path.join(resolved, rel);
    const composed = composeCoreFileBuffer(resolved, targetDir, rel);
    const meta = {
      sha256: sha256Buffer(composed.buffer),
      mode: getFileModeString(abs),
    };
    if (composed.overlay) {
      meta.overlay = composed.overlay;
      meta.overlaySha256 = composed.overlaySha256;
    }
    files[rel] = meta;
  }
  return {
    schema: 1,
    harness: "koduki/karakuri-harness",
    version: options.version || readHarnessVersion(),
    sourceRef: options.sourceRef || "main",
    files,
  };
}

function renderTemplate(templatePath, vars) {
  let content = fs.readFileSync(templatePath, "utf8");
  for (const [key, val] of Object.entries(vars)) {
    content = content.replaceAll(`{{${key}}}`, String(val));
  }
  return content;
}

function ensureGitignoreHasShip(targetDir) {
  const giPath = path.join(targetDir, ".gitignore");
  if (!fs.existsSync(giPath)) {
    fs.writeFileSync(giPath, "# Karakuri /ship local checkpoints\n.ship/\n", "utf8");
    return true;
  }
  const existing = fs.readFileSync(giPath, "utf8");
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(".ship/") || lines.includes(".ship")) {
    return false;
  }
  const prefix = existing.endsWith("\n") || existing.length === 0 ? "" : "\n";
  fs.writeFileSync(giPath, `${existing}${prefix}\n# Karakuri /ship local checkpoints\n.ship/\n`, "utf8");
  return true;
}

function writeCoreFile(coreDir, targetDir, rel, modeStr, buffer = null) {
  const src = path.join(coreDir, rel);
  const dest = path.join(targetDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const content = buffer ?? fs.readFileSync(src);
  fs.writeFileSync(dest, content);
  fs.chmodSync(dest, parseInt(modeStr || "0644", 8));
}

function removeEmptyParentDirs(targetDir, fileRel) {
  let current = path.dirname(path.join(targetDir, fileRel));
  const resolvedRoot = path.resolve(targetDir);
  while (path.resolve(current) !== resolvedRoot && path.resolve(current).startsWith(resolvedRoot)) {
    try {
      const entries = fs.readdirSync(current);
      if (entries.length === 0) {
        fs.rmdirSync(current);
        current = path.dirname(current);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

export function initRepo(options = {}) {
  const targetDir = path.resolve(options.target || options.targetDir || process.cwd());
  const coreDir = path.resolve(options.coreDir || DEFAULT_CORE_DIR);
  const templatesDir = path.resolve(options.templatesDir || DEFAULT_TEMPLATES_DIR);
  const name = options.name || path.basename(targetDir);
  const repo = options.repo || `koduki/${path.basename(targetDir)}`;
  const branch = options.branch || "main";
  const sourceRef = options.sourceRef || "main";
  const force = Boolean(options.force);

  fs.mkdirSync(targetDir, { recursive: true });

  const manifest = computeLockManifest(coreDir, { sourceRef, targetDir });
  const installedCore = [];
  for (const [rel, meta] of Object.entries(manifest.files)) {
    const composed = composeCoreFileBuffer(coreDir, targetDir, rel);
    writeCoreFile(coreDir, targetDir, rel, meta.mode, composed.buffer);
    installedCore.push(rel);
  }

  const lockRel = ".agents/karakuri.lock.json";
  const lockAbs = path.join(targetDir, lockRel);
  fs.mkdirSync(path.dirname(lockAbs), { recursive: true });
  fs.writeFileSync(lockAbs, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const vars = {
    PROJECT_NAME: name,
    REPOSITORY: repo,
    DEFAULT_BRANCH: branch,
    SOURCE_REF: sourceRef,
  };

  const overlayTargets = [
    { tmpl: "AGENTS.md.tmpl", dest: "AGENTS.md" },
    { tmpl: "ship.config.json.tmpl", dest: ".agents/ship.config.json" },
    { tmpl: "rules/domain-invariants.md.tmpl", dest: ".agents/rules/domain-invariants.md" },
    { tmpl: "repo-guards.mjs.tmpl", dest: "scripts/guards/repo-guards.mjs" },
    { tmpl: "workflows/harness-and-triage.yml.tmpl", dest: ".github/workflows/harness-and-triage.yml" },
  ];

  const scaffoldedOverlay = [];
  const skippedOverlay = [];
  for (const item of overlayTargets) {
    const destAbs = path.join(targetDir, item.dest);
    if (!force && fs.existsSync(destAbs)) {
      skippedOverlay.push(item.dest);
      continue;
    }
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    fs.writeFileSync(destAbs, renderTemplate(path.join(templatesDir, item.tmpl), vars), "utf8");
    scaffoldedOverlay.push(item.dest);
  }

  const gitignoreUpdated = ensureGitignoreHasShip(targetDir);

  return {
    action: "init",
    targetDir,
    version: manifest.version,
    sourceRef: manifest.sourceRef,
    installedCoreCount: installedCore.length,
    lockfile: lockRel,
    scaffoldedOverlay,
    skippedOverlay,
    gitignoreUpdated,
  };
}

function syncWorkflowSourceRef(targetDir, sourceRef, { check = false, enabled = true } = {}) {
  const workflowRel = ".github/workflows/harness-and-triage.yml";
  if (!enabled) {
    return { updated: false, file: workflowRel };
  }
  const workflowAbs = path.join(targetDir, workflowRel);
  if (!fs.existsSync(workflowAbs) || !fs.statSync(workflowAbs).isFile()) {
    return { updated: false, file: workflowRel };
  }
  const existing = fs.readFileSync(workflowAbs, "utf8");
  const updatedText = existing.replace(
    /(koduki\/karakuri-harness\/\.github\/workflows\/reusable-[A-Za-z0-9_.-]+\.ya?ml@)[^\s"']+/g,
    `$1${sourceRef}`,
  );
  if (updatedText === existing) {
    return { updated: false, file: workflowRel };
  }
  if (!check) {
    fs.writeFileSync(workflowAbs, updatedText, "utf8");
  }
  return { updated: true, file: workflowRel };
}

export function syncRepo(options = {}) {
  const targetDir = path.resolve(options.target || options.targetDir || process.cwd());
  const coreDir = path.resolve(options.coreDir || DEFAULT_CORE_DIR);
  const check = Boolean(options.check);

  const lockRel = ".agents/karakuri.lock.json";
  const lockAbs = path.join(targetDir, lockRel);
  let existingLock = null;
  if (fs.existsSync(lockAbs)) {
    try {
      existingLock = JSON.parse(fs.readFileSync(lockAbs, "utf8"));
    } catch {
      existingLock = null;
    }
  }

  const sourceRef = options.sourceRef || existingLock?.sourceRef || "main";
  const manifest = computeLockManifest(coreDir, { sourceRef, targetDir });
  const serializedLock = JSON.stringify(manifest, null, 2) + "\n";

  const added = [];
  const updated = [];
  const removed = [];

  for (const [rel, meta] of Object.entries(manifest.files)) {
    const destAbs = path.join(targetDir, rel);
    if (!fs.existsSync(destAbs)) {
      added.push(rel);
    } else {
      const currentSha = sha256File(destAbs);
      const currentMode = getFileModeString(destAbs);
      if (currentSha !== meta.sha256 || currentMode !== meta.mode) {
        updated.push(rel);
      }
    }
  }

  const oldFiles = existingLock?.files && typeof existingLock.files === "object"
    ? Object.keys(existingLock.files).map(normalizeRel)
    : [];
  for (const oldRel of oldFiles) {
    if (!(oldRel in manifest.files)) {
      const oldAbs = path.join(targetDir, oldRel);
      if (fs.existsSync(oldAbs)) {
        removed.push(oldRel);
      }
    }
  }

  const existingLockRaw = fs.existsSync(lockAbs) ? fs.readFileSync(lockAbs, "utf8") : "";
  const lockChanged = existingLockRaw !== serializedLock;
  const workflowSync = syncWorkflowSourceRef(targetDir, sourceRef, {
    check,
    enabled: options.syncWorkflowRef !== false,
  });
  const workflowRefUpdated = workflowSync.updated;
  const needsUpdate = added.length > 0 || updated.length > 0 || removed.length > 0 || lockChanged || workflowRefUpdated;

  if (!check && needsUpdate) {
    for (const rel of [...added, ...updated]) {
      const composed = composeCoreFileBuffer(coreDir, targetDir, rel);
      writeCoreFile(coreDir, targetDir, rel, manifest.files[rel].mode, composed.buffer);
    }
    for (const oldRel of removed) {
      const oldAbs = path.join(targetDir, oldRel);
      if (fs.existsSync(oldAbs)) {
        fs.unlinkSync(oldAbs);
        removeEmptyParentDirs(targetDir, oldRel);
      }
    }
    fs.mkdirSync(path.dirname(lockAbs), { recursive: true });
    fs.writeFileSync(lockAbs, serializedLock, "utf8");
  }

  return {
    action: "sync",
    check,
    targetDir,
    version: manifest.version,
    sourceRef,
    inSync: !needsUpdate,
    needsUpdate,
    added: added.sort(),
    updated: updated.sort(),
    removed: removed.sort(),
    lockChanged,
    workflowRefUpdated,
  };
}

export function verifyRepo(options = {}) {
  const targetDir = path.resolve(options.target || options.targetDir || process.cwd());
  const coreDir = path.resolve(options.coreDir || DEFAULT_CORE_DIR);
  const strictUpstream = Boolean(options.strictUpstream);

  const lockRel = ".agents/karakuri.lock.json";
  const lockAbs = path.join(targetDir, lockRel);
  const errors = [];

  if (!fs.existsSync(lockAbs)) {
    errors.push({ file: lockRel, reason: "Missing .agents/karakuri.lock.json" });
    return { passed: false, targetDir, checkedCount: 0, errors };
  }

  let lockData;
  try {
    lockData = JSON.parse(fs.readFileSync(lockAbs, "utf8"));
  } catch (err) {
    errors.push({ file: lockRel, reason: `Invalid JSON: ${err.message}` });
    return { passed: false, targetDir, checkedCount: 0, errors };
  }

  if (!lockData || typeof lockData.files !== "object" || Array.isArray(lockData.files)) {
    errors.push({ file: lockRel, reason: "Malformed lockfile: 'files' object missing" });
    return { passed: false, targetDir, checkedCount: 0, errors };
  }

  let checkedCount = 0;
  for (const [rawRel, meta] of Object.entries(lockData.files)) {
    const rel = normalizeRel(rawRel);
    checkedCount += 1;
    const abs = path.join(targetDir, rel);
    if (!fs.existsSync(abs)) {
      errors.push({ file: rel, reason: "Missing locked Core file" });
      continue;
    }
    const actualSha = sha256File(abs);
    if (meta?.sha256 && actualSha !== meta.sha256) {
      errors.push({ file: rel, reason: "SHA-256 mismatch against karakuri.lock.json" });
    }
    if (meta?.overlay && meta?.overlaySha256) {
      const overlayRel = normalizeRel(meta.overlay);
      const overlayAbs = path.join(targetDir, overlayRel);
      if (!fs.existsSync(overlayAbs)) {
        errors.push({ file: overlayRel, reason: `Missing agent overlay referenced by ${rel}` });
      } else {
        const actualOverlaySha = sha256File(overlayAbs);
        if (actualOverlaySha !== meta.overlaySha256) {
          errors.push({
            file: overlayRel,
            reason: `Agent overlay ${overlayRel} changed without recomposing ${rel} (overlaySha256 mismatch)`,
          });
        }
      }
    }
  }

  if (strictUpstream) {
    const upstream = computeLockManifest(coreDir, {
      sourceRef: lockData.sourceRef || "main",
      targetDir,
    });
    for (const [rel, meta] of Object.entries(upstream.files)) {
      const locked = lockData.files[rel];
      if (!locked) {
        errors.push({ file: rel, reason: "Core file missing from karakuri.lock.json (outdated against upstream)" });
      } else if (
        locked.sha256 !== meta.sha256 ||
        locked.mode !== meta.mode ||
        (locked.overlay || null) !== (meta.overlay || null) ||
        (locked.overlaySha256 || null) !== (meta.overlaySha256 || null)
      ) {
        errors.push({ file: rel, reason: "Core file differs from upstream koduki/karakuri-harness" });
      }
    }
    for (const rel of Object.keys(lockData.files).map(normalizeRel)) {
      if (!(rel in upstream.files)) {
        errors.push({ file: rel, reason: "Stale file present in karakuri.lock.json that was removed upstream" });
      }
    }
  }

  return {
    passed: errors.length === 0,
    targetDir,
    version: lockData.version || null,
    sourceRef: lockData.sourceRef || null,
    checkedCount,
    strictUpstream,
    errors,
  };
}

export function getStatus(options = {}) {
  const targetDir = path.resolve(options.target || options.targetDir || process.cwd());
  const coreDir = path.resolve(options.coreDir || DEFAULT_CORE_DIR);
  const verification = verifyRepo({ target: targetDir, coreDir, strictUpstream: false });
  const upstreamSync = syncRepo({ target: targetDir, coreDir, check: true });

  const rulesDir = path.join(targetDir, ".agents", "rules");
  const ruleFiles = fs.existsSync(rulesDir)
    ? fs.readdirSync(rulesDir).filter((f) => f.endsWith(".md")).sort().map((f) => `.agents/rules/${f}`)
    : [];

  const agentOverlaysDir = path.join(targetDir, ".agents", "agent-overlays");
  const agentOverlayFiles = fs.existsSync(agentOverlaysDir)
    ? fs.readdirSync(agentOverlaysDir).filter((f) => f.endsWith(".md")).sort().map((f) => `.agents/agent-overlays/${f}`)
    : [];

  return {
    targetDir,
    installed: fs.existsSync(path.join(targetDir, ".agents", "karakuri.lock.json")),
    version: verification.version,
    sourceRef: verification.sourceRef,
    integrityPassed: verification.passed,
    integrityErrors: verification.errors,
    upstreamInSync: upstreamSync.inSync,
    upstreamDiff: {
      added: upstreamSync.added,
      updated: upstreamSync.updated,
      removed: upstreamSync.removed,
      workflowRefUpdated: upstreamSync.workflowRefUpdated,
    },
    overlay: {
      agentsMd: fs.existsSync(path.join(targetDir, "AGENTS.md")),
      shipConfig: fs.existsSync(path.join(targetDir, ".agents", "ship.config.json")),
      repoGuards: fs.existsSync(path.join(targetDir, "scripts", "guards", "repo-guards.mjs")),
      harnessWorkflow: fs.existsSync(path.join(targetDir, ".github", "workflows", "harness-and-triage.yml")),
      rules: ruleFiles,
      agentOverlays: agentOverlayFiles,
    },
  };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const booleans = new Set();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (
        ["force", "check", "json", "strict-upstream"].includes(arg.slice(2)) ||
        i + 1 >= rest.length ||
        rest[i + 1].startsWith("--")
      ) {
        booleans.add(arg.slice(2));
      } else {
        flags[arg.slice(2)] = rest[++i];
      }
    }
  }
  return { command, flags, booleans };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { command, flags, booleans } = parseCliArgs(process.argv.slice(2));
  const asJson = booleans.has("json");
  const target = flags.target || process.cwd();

  try {
    switch (command) {
      case "init": {
        const res = initRepo({
          target,
          name: flags.name,
          repo: flags.repo,
          branch: flags.branch || "main",
          sourceRef: flags["source-ref"] || "main",
          force: booleans.has("force"),
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "sync": {
        const res = syncRepo({
          target,
          sourceRef: flags["source-ref"],
          check: booleans.has("check"),
        });
        console.log(JSON.stringify(res, null, 2));
        if (res.check && !res.inSync) process.exit(1);
        break;
      }
      case "verify": {
        const res = verifyRepo({
          target,
          strictUpstream: booleans.has("strict-upstream"),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.passed) {
          console.log(
            `OK: karakuri verify passed (${res.checkedCount} locked files, version=${res.version}, sourceRef=${res.sourceRef}).`,
          );
        } else {
          console.error(`VERIFY FAILED (${res.errors.length} issue(s)):`);
          for (const e of res.errors) {
            console.error(`- ${e.file}: ${e.reason}`);
          }
        }
        process.exit(res.passed ? 0 : 1);
        break;
      }
      case "status": {
        const res = getStatus({ target });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      default:
        console.error(
          "Usage: karakuri <init|sync|verify|status> --target <dir> [--name <Name>] [--repo <owner/repo>] [--branch main] [--source-ref <ref>] [--force] [--check] [--strict-upstream] [--json]",
        );
        process.exit(1);
    }
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }));
    process.exit(1);
  }
}
