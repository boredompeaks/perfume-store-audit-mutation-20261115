#!/usr/bin/env node
/**
 * Post-hoc step analysis and verdict writer.
 *
 *   node harness/cli/analyze.js \
 *     --in results/<run>/k6.json \
 *     --meta results/<run>/meta.json \
 *     --invariants results/<run>/invariants.json \
 *     --out results/<run>/verdict.json
 *
 * Input k6.json is the `--out json=` export. meta.json supplies
 * {run_id, platform, version, profile, family}. Optional resources.json is an
 * array of {time, cpu_pct, mem_pct, db} samples.
 *
 * The SLO, knee and failure are computed here, never during the load.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseK6JsonLines, collectSteps } from '../src/steps.js';
import { analyzeSteps, summarizeAnalysis } from '../src/slo.js';
import { buildVerdict, writeVerdict, validateVerdict } from '../src/verdict.js';
import { loadMatrix } from '../src/matrix.js';
import { buildLoadShape } from '../src/schedule.js';

function parseArgs(argv) {
  const args = { bucket: 30, out: null, input: null, meta: null, invariants: null, resources: null, matrix: null, shape: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--in') args.input = argv[++index];
    else if (arg === '--out') args.out = argv[++index];
    else if (arg === '--meta') args.meta = argv[++index];
    else if (arg === '--invariants') args.invariants = argv[++index];
    else if (arg === '--resources') args.resources = argv[++index];
    else if (arg === '--matrix') args.matrix = argv[++index];
    else if (arg === '--bucket') args.bucket = Number(argv[++index]);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function readJson(path, fallback = null) {
  if (!path) return fallback;
  return JSON.parse(readFileSync(resolve(path), 'utf8'));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.input) {
    console.log('usage: node harness/cli/analyze.js --in k6.json --meta meta.json [--invariants invariants.json] [--resources resources.json] [--matrix matrix.yaml] [--bucket 30] [--out verdict.json]');
    return args.help ? 0 : 1;
  }
  const meta = readJson(args.meta, {});
  if (!meta.platform) throw new Error('meta.json must include platform (a platform from schemas/verdict.schema.json)');
  const invariants = readJson(args.invariants, {});
  const resources = readJson(args.resources, []);
  const matrixText = args.matrix ? readFileSync(resolve(args.matrix), 'utf8') : null;
  const matrix = matrixText ? loadMatrix(matrixText) : null;
  const shape = meta.schedule?.segments
    ? { totalSeconds: meta.schedule.durationSeconds, segments: meta.schedule.segments }
    : null;
  const samples = parseK6JsonLines(readFileSync(resolve(args.input), 'utf8'));
  const steps = collectSteps(samples, {
    bucketSeconds: args.bucket,
    startTime: meta.started_at ? Date.parse(meta.started_at) : undefined,
    shape,
    resources,
  });
  const slo = meta.slo || matrix?.slo || { p95Ms: 1000, unexpectedErrorRate: 0.01, sustained5xx: 0 };
  const analysis = analyzeSteps(steps, slo, { sustainedSteps: meta.sustained_steps ?? 2 });
  const verdict = buildVerdict({
    runId: meta.run_id || 'local',
    platform: meta.platform,
    version: meta.version || 'unknown',
    profile: meta.profile || 'oob',
    family: meta.family || 'combined',
    steps: analysis.steps,
    invariants,
    capabilitiesGaps: meta.capabilities_gaps || [],
    limitations: [
      ...(meta.limitations || []),
      'Knee/failure computed post hoc from bucketed k6 samples.',
    ],
  });
  const validation = validateVerdict(verdict);
  if (args.out) {
    writeVerdict(verdict, (path, json) => writeFileSync(resolve(path), json), { path: args.out });
    console.log(`wrote ${args.out} (${validation.valid ? 'schema-valid' : `INVALID: ${validation.errors.join('; ')}`})`);
  }
  console.log(JSON.stringify({ steps: steps.length, ...summarizeAnalysis(analysis), valid: validation.valid }, null, 2));
  return validation.valid ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`analyze: ${error.message}`);
  process.exitCode = 1;
}
