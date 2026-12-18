#!/usr/bin/env node
'use strict';

/**
 * manifest.js - version/config manifest for results/<run-id>/.
 *
 * Records pinned platform versions, declared image references (and resolved
 * digests when already present locally), hashes of every input that shaped
 * the run, host/toolchain versions, and the selected configuration.
 *
 * Secrets are never recorded: only environment variable NAMES from
 * adapters/<platform>/.env.example are listed.
 *
 * Usage:
 *   manifest.js --run-dir DIR --platform P --profile oob|tuned --phase NAME
 *               [--families a,b] [--k6-script FILE] [--dry-run] [--no-digests]
 */

const fs = require('node:fs');
const path = require('node:path');
const bench = require('./lib/bench');

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function parseArgs(argv) {
  const opts = { families: [], dryRun: false, digests: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--run-dir': opts.runDir = path.resolve(next()); break;
      case '--platform': opts.platform = next(); break;
      case '--profile': opts.profile = next(); break;
      case '--phase': opts.phase = next(); break;
      case '--families': opts.families = next().split(',').filter(Boolean); break;
      case '--k6-script': opts.k6Script = path.resolve(next()); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--no-digests': opts.digests = false; break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!opts.runDir || !opts.platform || !opts.profile || !opts.phase) {
    throw new Error('--run-dir, --platform, --profile and --phase are required');
  }
  if (!bench.PLATFORMS.includes(opts.platform)) throw new Error(`unknown platform: ${opts.platform}`);
  if (!['oob', 'tuned'].includes(opts.profile)) throw new Error(`unknown profile: ${opts.profile}`);
  return opts;
}

function capabilityVersion(platform) {
  const file = path.join(bench.adapterDir(platform), 'capabilities.json');
  const caps = bench.readJson(file, {});
  const direct = caps[`${platform}_version`];
  if (direct) return String(direct);
  if (caps.version) return String(caps.version);
  if (caps.versions && typeof caps.versions === 'object') {
    return Object.entries(caps.versions).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  return 'unknown';
}

function cleanImageRef(ref) {
  if (!ref || ref.startsWith('*')) return null;
  const withDefault = /^\$\{[^:}]+:-([^}]+)\}$/.exec(ref);
  if (withDefault) return withDefault[1];
  if (ref.startsWith('$')) return null;
  return ref;
}

function imageReferences(platform) {
  const refs = new Set();
  const files = [
    path.join(bench.adapterDir(platform), 'compose.yml'),
    path.join(bench.adapterDir(platform), 'compose.tuned.yml'),
    path.join(bench.RUNNER_DIR, 'compose', 'nginx.compose.yml'),
  ].filter(bench.fileExists);
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const image = /^\s*image:\s*([^\s#]+)/.exec(line);
      if (image) {
        const cleaned = cleanImageRef(image[1]);
        if (cleaned) refs.add(cleaned);
      }
      const anchor = /^\s*x-[\w-]+:\s*&\S+\s+([^\s#]+)/.exec(line);
      if (anchor) {
        const cleaned = cleanImageRef(anchor[1]);
        if (cleaned) refs.add(cleaned);
      }
    }
  }
  if (!refs.size) refs.add('nginx:1.27.4-alpine');
  return [...refs].sort();
}

function resolveDigest(image) {
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync(
      'docker',
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', image],
      { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const digests = JSON.parse(out || '[]');
    return digests.length ? digests[0] : null;
  } catch {
    return null;
  }
}

function hashInputs(platform, k6Script) {
  const files = [
    path.join(bench.REPO_ROOT, 'matrix.yaml'),
    path.join(bench.REPO_ROOT, 'dataset.yaml'),
    path.join(bench.REPO_ROOT, 'nginx', 'nginx.conf'),
    path.join(bench.REPO_ROOT, 'schemas', 'verdict.schema.json'),
    path.join(bench.adapterDir(platform), 'compose.yml'),
    path.join(bench.adapterDir(platform), 'compose.tuned.yml'),
    path.join(bench.adapterDir(platform), 'adapter.js'),
    path.join(bench.adapterDir(platform), 'capabilities.json'),
    path.join(bench.adapterDir(platform), 'invariants.sql'),
    path.join(bench.adapterDir(platform), 'tuning.md'),
    path.join(bench.adapterDir(platform), 'README.md'),
    path.join(bench.RUNNER_DIR, 'bench.sh'),
    path.join(bench.RUNNER_DIR, 'adapter-driver.js'),
    path.join(bench.RUNNER_DIR, 'stack_cgroup.sh'),
    path.join(bench.RUNNER_DIR, 'plan.js'),
    path.join(bench.RUNNER_DIR, 'collect.js'),
    path.join(bench.RUNNER_DIR, 'verdict.js'),
    path.join(bench.RUNNER_DIR, 'report.js'),
    path.join(bench.RUNNER_DIR, 'manifest.js'),
    path.join(bench.RUNNER_DIR, 'lib', 'bench.js'),
    path.join(bench.RUNNER_DIR, 'lib', 'common.sh'),
    path.join(bench.RUNNER_DIR, 'lib', 'compose.sh'),
    path.join(bench.RUNNER_DIR, 'compose', 'nginx.compose.yml'),
    k6Script,
  ].filter(Boolean);
  const hashes = {};
  for (const file of files) {
    const rel = path.relative(bench.REPO_ROOT, file);
    if (bench.fileExists(file)) hashes[rel] = bench.sha256File(file);
    else hashes[rel] = null;
  }
  return hashes;
}

/**
 * Records which tuning inputs are actually active. The runner applies an
 * adapter's compose.tuned.yml only for the tuned profile (runner/lib/compose.sh),
 * so the manifest mirrors that exact rule instead of trusting tuning.md prose.
 * For platforms tuned through .env values there is no overlay; `settings` is
 * then empty and the recorded profile still distinguishes oob from tuned.
 */
function tuningInfo(platform, profile) {
  const dir = bench.adapterDir(platform);
  const baseFile = path.join(dir, 'compose.yml');
  const overlayFile = path.join(dir, 'compose.tuned.yml');
  const hasOverlay = bench.fileExists(overlayFile);
  const overlayApplied = profile === 'tuned' && hasOverlay;
  const settings = [];
  if (overlayApplied) {
    // Debian ships js-yaml as a system module; this is not an npm install.
    const yaml = require('js-yaml');
    const overlay = yaml.load(fs.readFileSync(overlayFile, 'utf8')) || {};
    for (const [service, values] of Object.entries(overlay.services || {})) {
      for (const [key, value] of Object.entries(values || {})) {
        settings.push({ service, key, value });
      }
    }
  }
  return {
    profile,
    active: {
      overlay_applied: overlayApplied,
      overlay: overlayApplied ? path.relative(bench.REPO_ROOT, overlayFile) : null,
      overlay_sha256: overlayApplied ? bench.sha256File(overlayFile) : null,
      settings,
      settings_sha256: bench.sha256Text(JSON.stringify(settings)),
    },
    oob: {
      // The oob profile never layers an adapter overlay: vendor defaults stay
      // in place in compose.yml.
      overlay_applied: false,
      vendor_defaults: true,
      base_compose: path.relative(bench.REPO_ROOT, baseFile),
      base_compose_sha256: bench.fileExists(baseFile) ? bench.sha256File(baseFile) : null,
    },
  };
}

function envNames(platform) {
  const file = path.join(bench.adapterDir(platform), '.env.example');
  if (!bench.fileExists(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line))
    .filter(Boolean)
    .map((match) => match[1])
    .sort();
}

function buildManifest(opts) {
  const images = imageReferences(opts.platform).map((image) => ({
    reference: image,
    resolved_digest: opts.dryRun || !opts.digests ? null : resolveDigest(image),
  }));
  return {
    schema: 'commerce-bench/manifest/1',
    run_id: path.basename(opts.runDir),
    created_at: new Date().toISOString(),
    platform: opts.platform,
    platform_version: capabilityVersion(opts.platform),
    profile: opts.profile,
    phase: opts.phase,
    families: opts.families,
    adapter_present: bench.adapterPresent(opts.platform),
    host: bench.hostInfo(),
    toolchain: bench.toolchainInfo(),
    images,
    inputs: hashInputs(opts.platform, opts.k6Script),
    config: {
      cgroup: {
        sut: process.env.BENCH_SUT_CGROUP || process.env.BENCH_CGROUP_PARENT || 'bench.slice',
        generator: process.env.BENCH_GENERATOR_CGROUP || 'benchgen.slice',
        layout: process.env.BENCH_CGROUP_LAYOUT || 'slice',
        cpu_max: '400000 100000',
        memory_max_bytes: 4294967296,
        memory_swap_max: 0,
        generator_cpu_max: '200000 100000',
        generator_memory_max_bytes: 2147483648,
      },
      nginx: {
        config: 'nginx/nginx.conf',
        shared: true,
        inside_sut_cgroup: true,
        host_port: 8080,
      },
      profile: opts.profile,
      tuning: tuningInfo(opts.platform, opts.profile),
      k6_script: opts.k6Script ? path.relative(bench.REPO_ROOT, opts.k6Script) : null,
    },
    environment: {
      // Names only. Values (including secrets) are deliberately omitted.
      adapter_env_names: envNames(opts.platform),
      secret_values_recorded: false,
    },
    notes: [
      'N/A sentinel for numeric fields is -1.',
      'Image digests are resolved only from images already present locally; no pull happens here.',
    ],
  };
}

function main(argv) {
  const opts = parseArgs(argv);
  bench.ensureDir(opts.runDir);
  const manifest = buildManifest(opts);
  if (opts.dryRun) {
    process.stdout.write(`${JSON.stringify({ ...manifest, dry_run: true }, null, 2)}\n`);
    return;
  }
  const file = bench.writeJson(path.join(opts.runDir, 'manifest.json'), manifest);
  process.stderr.write(`[bench] wrote ${file}\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] manifest error: ${error.message}\n`);
    process.exit(2);
  }
}

module.exports = { buildManifest, capabilityVersion, imageReferences, envNames, tuningInfo };
