'use strict';

/**
 * Shared Node helpers for the commerce-bench runner.
 * No npm dependencies beyond the system-provided js-yaml.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RUNNER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(RUNNER_DIR, '..');

// Canonical platform list (matches schemas/verdict.schema.json).
const PLATFORMS = ['cartwright', 'saleor', 'medusa', 'bagisto', 'woocommerce'];

// N/A sentinel for numeric fields (the JSON schema only allows numbers).
const NA = -1;

function adapterDir(platform) {
  return path.join(REPO_ROOT, 'adapters', platform);
}

function adapterPresent(platform) {
  return fs.existsSync(path.join(adapterDir(platform), 'compose.yml'));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[:]/g, '').replace(/-/g, '');
}

function runId({ phase, platform, profile, repetition }) {
  return `${utcStamp()}__${phase}__${platform}__${profile}__r${repetition}`;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function dirExists(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Loads matrix.yaml even though it currently has a few un-commented prose
 * lines before the first key (lines 3-5). The repair only comments leading
 * prose; valid YAML is never rewritten. The repair is reported, not hidden.
 */
function loadYamlTolerant(file) {
  let yaml;
  try {
    // Debian ships js-yaml as a system module; this is not an npm install.
    yaml = require('js-yaml');
  } catch {
    throw new Error('js-yaml is required to read YAML (install node-js-yaml or run npm install js-yaml)');
  }
  const original = fs.readFileSync(file, 'utf8');
  try {
    return { data: yaml.load(original), repaired: false, text: original };
  } catch (firstError) {
    const repairedText = commentLeadingProse(original);
    if (repairedText === original) throw firstError;
    const data = yaml.load(repairedText);
    process.stderr.write(
      `[bench] WARN: ${path.relative(REPO_ROOT, file)} is not valid YAML as written; ` +
        'un-commented prose before the first key was treated as comments. Fix the file.\n',
    );
    return { data, repaired: true, text: repairedText };
  }
}

function commentLeadingProse(text) {
  const lines = text.split(/\r?\n/);
  let firstKey = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(line) || /^---\s*$/.test(line)) {
      firstKey = i;
      break;
    }
  }
  if (firstKey <= 0) return text;
  for (let i = 0; i < firstKey; i += 1) {
    if (lines[i].trim() && !lines[i].trimStart().startsWith('#')) lines[i] = `# ${lines[i]}`;
  }
  return lines.join('\n');
}

function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function summarize(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!nums.length) return { count: 0, min: null, median: null, max: null, mean: null };
  return {
    count: nums.length,
    min: Math.min(...nums),
    median: median(nums),
    max: Math.max(...nums),
    mean: nums.reduce((a, b) => a + b, 0) / nums.length,
  };
}

function pruneUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function parseDuration(text, fallback = null) {
  if (text === undefined || text === null || text === '') return fallback;
  if (typeof text === 'number') return text;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(String(text).trim());
  if (!match) return fallback;
  const value = Number(match[1]);
  const unit = { ms: 0.001, s: 1, m: 60, h: 3600 }[match[2]];
  return Math.round(value * unit);
}

function hostInfo() {
  const cpus = os.cpus();
  let osRelease = {};
  try {
    osRelease = Object.fromEntries(
      fs.readFileSync('/etc/os-release', 'utf8').split(/\r?\n/).filter(Boolean)
        .map((line) => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1).replace(/^"|"$/g, '')];
        }),
    );
  } catch { /* not Linux or no os-release */ }
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    kernel: os.release(),
    os: osRelease.PRETTY_NAME || `${os.type()} ${os.release()}`,
    cpu_model: cpus[0]?.model || 'unknown',
    cpu_count: cpus.length,
    memory_total_bytes: os.totalmem(),
    node: process.version,
  };
}

function commandVersion(cmd, args = ['--version']) {
  try {
    const { execFileSync } = require('node:child_process');
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0];
  } catch {
    return null;
  }
}

function toolchainInfo() {
  return pruneUndefined({
    node: process.version,
    docker: commandVersion('docker', ['--version']),
    docker_compose: commandVersion('docker', ['compose', 'version']),
    k6: commandVersion('k6', ['version']),
    shellcheck: commandVersion('shellcheck', ['--version']),
    jq: commandVersion('jq', ['--version']),
  });
}

module.exports = {
  RUNNER_DIR,
  REPO_ROOT,
  PLATFORMS,
  NA,
  adapterDir,
  adapterPresent,
  ensureDir,
  utcStamp,
  runId,
  sha256File,
  sha256Text,
  readJson,
  writeJson,
  fileExists,
  dirExists,
  loadYamlTolerant,
  commentLeadingProse,
  median,
  summarize,
  pruneUndefined,
  parseDuration,
  hostInfo,
  toolchainInfo,
  commandVersion,
};
