#!/usr/bin/env node
'use strict';

/**
 * Static validation for media parity and the Saleor tuned overlay.
 *
 * It never starts a stack, pulls an image or sends load:
 *   - compares every seeding path with the one canonical media file;
 *   - verifies the PNG dimensions, byte count and sha256 in MANIFEST.json;
 *   - parses the Compose files (docker compose config, if available) and
 *     checks that Saleor's tuned overlay is merged only for tuned;
 *   - builds the runner manifest in --dry-run mode and checks its tuning entry.
 *
 * Usage: node media/validate.js
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const MEDIA_FILE = path.join(__dirname, 'bench-product.png');
const MANIFEST_FILE = path.join(__dirname, 'MANIFEST.json');

const failures = [];
const skips = [];

function check(condition, message) {
  if (condition) {
    process.stdout.write(`ok   ${message}\n`);
  } else {
    process.stdout.write(`FAIL ${message}\n`);
    failures.push(message);
  }
}

function rel(file) {
  return path.relative(REPO_ROOT, file);
}

function read(relative) {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
    ...options,
  });
}

/* ------------------------------------------------------------------ */
/* 1. Canonical media set                                             */
/* ------------------------------------------------------------------ */

const media = fs.readFileSync(MEDIA_FILE);
const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));

check(media.length === manifest.bytes, `canonical image is ${manifest.bytes} bytes`);
check(sha256(media) === manifest.sha256, `canonical image sha256 is ${manifest.sha256}`);
check(media.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'canonical image has a PNG signature');
check(media.toString('ascii', 12, 16) === 'IHDR', 'canonical image has an IHDR chunk');
check(media.readUInt32BE(16) === manifest.width, `canonical image width is ${manifest.width}`);
check(media.readUInt32BE(20) === manifest.height, `canonical image height is ${manifest.height}`);

/* ------------------------------------------------------------------ */
/* 2. Every adapter reads the canonical file instead of embedding one  */
/* ------------------------------------------------------------------ */

const mediaSources = {
  'adapters/cartwright/fixtures/seed.py': ['BENCH_MEDIA_FILE', 'bench-product.png', 'products/bench-product.png'],
  'adapters/saleor/adapter.js': ['BENCH_MEDIA_FILE', 'bench-product.png'],
  'adapters/woocommerce/fixtures/seed.php': ['/bench/media/bench-product.png'],
  'adapters/bagisto/fixtures/BenchDatasetSeeder.php': ['/bench/media/bench-product.png', 'products/bench-product.png'],
  'adapters/medusa/fixtures/medusa-app/src/scripts/seed.ts': ['/bench/media/bench-product.png'],
};
for (const [file, needles] of Object.entries(mediaSources)) {
  const text = read(file);
  for (const needle of needles) {
    check(text.includes(needle), `${file} references ${needle}`);
  }
  check(!/iVBORw0KGgo/.test(text), `${file} no longer embeds a PNG copy`);
}

const mounts = {
  'adapters/cartwright/compose.yml': '../../media:/opt/bench-media:ro',
  'adapters/saleor/compose.yml': null,
  'adapters/woocommerce/compose.yml': '../../media:/bench/media:ro',
  'adapters/bagisto/compose.yml': '../../media:/bench/media:ro',
  'adapters/medusa/compose.yml': '../../media:/bench/media:ro',
};
for (const [file, mount] of Object.entries(mounts)) {
  if (mount) check(read(file).includes(mount), `${file} mounts the canonical media directory`);
}

/* ------------------------------------------------------------------ */
/* 3. Compose parses, and Saleor tuned is merged only for tuned        */
/* ------------------------------------------------------------------ */

const composeEnv = {
  ...process.env,
  APP_KEY: 'bench',
  APP_UPSTREAM: 'api:8000',
  BENCH_CGROUP_PARENT: 'bench.slice',
  BENCH_SUT_CGROUP: 'bench.slice',
  BENCH_NGINX_CONF: path.join(REPO_ROOT, 'nginx', 'nginx.conf'),
  BENCH_NGINX_PORT: '8080',
  BENCH_HTTP_PORT: '18080',
  BENCH_PORT: '18080',
  COOKIE_SECRET: 'bench',
  DJANGO_SECRET_KEY: 'bench',
  JWT_SECRET: 'bench',
  MYSQL_PASSWORD: 'bench',
  MYSQL_ROOT_PASSWORD: 'bench',
  POSTGRES_PASSWORD: 'bench',
  SALEOR_DB_PASSWORD: 'bench',
  SALEOR_SECRET_KEY: 'bench',
  TOTP_ENCRYPTION_KEY: 'bench',
  WOO_ADMIN_PASSWORD: 'bench',
  BENCH_CUSTOMER_PASSWORD: 'bench',
};

const docker = run('docker', ['compose', 'version'], { env: composeEnv });
if (docker.status !== 0) {
  skips.push('docker compose is not available; compose parsing skipped');
  process.stdout.write('skip docker compose is not available; compose parsing skipped\n');
} else {
  let yaml = null;
  try {
    // Debian ships js-yaml as a system module; this is not an npm install.
    yaml = require('js-yaml');
  } catch {
    skips.push('js-yaml is not available; compose semantics skipped');
    process.stdout.write('skip js-yaml is not available; compose semantics skipped\n');
  }

  const nginx = path.join(REPO_ROOT, 'runner', 'compose', 'nginx.compose.yml');
  const composeConfig = (platform, extra = []) => {
    const dir = path.join(REPO_ROOT, 'adapters', platform);
    const args = [
      'compose',
      '--project-directory', dir,
      '-f', path.join(dir, 'compose.yml'),
      ...extra,
      '-f', nginx,
      'config',
    ];
    const result = run('docker', args, { env: composeEnv });
    check(result.status === 0, `docker compose config parses ${platform}${extra.length ? ' + tuned overlay' : ''}${result.status === 0 ? '' : `: ${(result.stderr || '').trim().split('\n').pop()}`}`);
    return result;
  };

  const saleorOob = composeConfig('saleor');
  const saleorTuned = composeConfig('saleor', ['-f', path.join(REPO_ROOT, 'adapters', 'saleor', 'compose.tuned.yml')]);
  composeConfig('cartwright');
  composeConfig('medusa');
  composeConfig('bagisto');
  composeConfig('woocommerce');

  if (yaml && saleorOob.status === 0 && saleorTuned.status === 0) {
    const oob = yaml.load(saleorOob.stdout) || {};
    const tuned = yaml.load(saleorTuned.stdout) || {};
    const cmd = (config, service) => [].concat(config.services?.[service]?.command || []).join(' ');

    check(!cmd(oob, 'api').includes('--workers=4'), 'Saleor oob api keeps the image default command');
    check(!cmd(oob, 'db').includes('shared_buffers=512MB'), 'Saleor oob db keeps PostgreSQL defaults');
    check(!cmd(oob, 'redis').includes('192mb'), 'Saleor oob redis keeps Redis defaults');

    check(cmd(tuned, 'api').includes('--workers=4'), 'Saleor tuned api command is applied');
    check(cmd(tuned, 'worker').includes('--concurrency 4'), 'Saleor tuned worker concurrency is applied');
    check(cmd(tuned, 'db').includes('shared_buffers=512MB'), 'Saleor tuned db settings are applied');
    check(cmd(tuned, 'redis').includes('192mb'), 'Saleor tuned redis settings are applied');
  }
}

/* ------------------------------------------------------------------ */
/* 4. Manifest records what is active                                 */
/* ------------------------------------------------------------------ */

function manifestFor(profile) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `bench-media-${profile}-`));
  const result = run('node', [
    'runner/manifest.js',
    '--run-dir', runDir,
    '--platform', 'saleor',
    '--profile', profile,
    '--phase', 'validate',
    '--dry-run',
  ]);
  if (result.status !== 0) {
    check(false, `manifest dry-run for ${profile} succeeds: ${(result.stderr || '').trim()}`);
    return null;
  }
  return JSON.parse(result.stdout);
}

const tunedManifest = manifestFor('tuned');
const oobManifest = manifestFor('oob');
if (tunedManifest && oobManifest) {
  const tuned = tunedManifest.config.tuning;
  const oob = oobManifest.config.tuning;
  const settings = (entry) => entry.active.settings;
  const has = (entry, service, needle) =>
    settings(entry).some((item) => item.service === service && JSON.stringify(item.value).includes(needle));

  check(tuned.active.overlay_applied === true, 'manifest tuned run applies the Saleor overlay');
  check(String(tuned.active.overlay).endsWith('adapters/saleor/compose.tuned.yml'), 'manifest tuned run names compose.tuned.yml');
  check(/^[0-9a-f]{64}$/.test(tuned.active.overlay_sha256 || ''), 'manifest tuned run records the overlay sha256');
  check(has(tuned, 'api', '--workers=4'), 'manifest tuned run records api workers=4');
  check(has(tuned, 'db', 'shared_buffers=512MB'), 'manifest tuned run records db shared_buffers=512MB');
  check(has(tuned, 'redis', '192mb'), 'manifest tuned run records redis maxmemory=192mb');
  check(tuned.oob.overlay_applied === false && tuned.oob.vendor_defaults === true, 'manifest keeps the oob baseline at vendor defaults');

  check(oob.active.overlay_applied === false, 'manifest oob run applies no overlay');
  check(settings(oob).length === 0, 'manifest oob run records no tuned settings');
  check(oob.oob.vendor_defaults === true, 'manifest oob run is vendor defaults');
}

/* ------------------------------------------------------------------ */

if (skips.length) process.stdout.write(`\nskipped: ${skips.join('; ')}\n`);
if (failures.length) {
  process.stderr.write(`\n${failures.length} check(s) failed\n`);
  process.exit(1);
}
process.stdout.write('\nall static media/tuning checks passed\n');
