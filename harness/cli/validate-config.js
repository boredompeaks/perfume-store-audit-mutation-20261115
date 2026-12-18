#!/usr/bin/env node
/**
 * Validate matrix.yaml and dataset.yaml without touching a platform.
 *
 *   node harness/cli/validate-config.js [--json] [--matrix PATH] [--dataset PATH]
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMatrix, validateMatrix } from '../src/matrix.js';
import { loadDatasetConfig } from '../src/dataset.js';
import { shapeMetadata } from '../src/schedule.js';
import { buildLoadShape } from '../src/schedule.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');

function parseArgs(argv) {
  const args = { json: false, matrix: resolve(REPO, 'matrix.yaml'), dataset: resolve(REPO, 'dataset.yaml') };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') args.json = true;
    else if (arg === '--matrix') args.matrix = resolve(argv[++index]);
    else if (arg === '--dataset') args.dataset = resolve(argv[++index]);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node harness/cli/validate-config.js [--json] [--matrix PATH] [--dataset PATH]');
    return 0;
  }
  const matrixText = readFileSync(args.matrix, 'utf8');
  const datasetText = readFileSync(args.dataset, 'utf8');
  const dataset = loadDatasetConfig(datasetText);
  const matrix = loadMatrix(matrixText, { dataset });
  const validation = validateMatrix(matrix);

  // Build every enabled profile once so a bad shape fails here, not mid-run.
  const shapes = {};
  for (const [name, profile] of Object.entries(matrix.profiles)) {
    const phase = matrix.runOrder.find((entry) => entry.profile === name);
    const families = phase?.families?.length ? phase.families : Object.keys(matrix.families);
    const shape = buildLoadShape(profile, { seed: profile.randomization.seed, matrix, families });
    shapes[name] = shapeMetadata(shape, { maxSegments: 5, maxWindows: 3, maxEvents: 3 });
  }

  const report = {
    matrix: args.matrix,
    dataset: args.dataset,
    families: Object.keys(matrix.families),
    profiles: Object.keys(matrix.profiles),
    run_order: matrix.runOrder.map((entry) => entry.phase),
    slo: matrix.slo,
    dataset_counts: Object.fromEntries(Object.entries(dataset).filter(([, value]) => typeof value === 'number')),
    dataset_warnings: dataset.warnings,
    validation,
    shapes,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`matrix:  ${report.matrix}`);
    console.log(`dataset: ${report.dataset}`);
    console.log(`families: ${report.families.join(', ')}`);
    console.log(`profiles: ${report.profiles.join(', ')}`);
    console.log(`run order: ${report.run_order.join(' -> ')}`);
    console.log(`slo: p95<=${matrix.slo.p95Ms}ms, unexpected<${matrix.slo.unexpectedErrorRate}, sustained_5xx=${matrix.slo.sustained5xx}`);
    for (const [name, shape] of Object.entries(shapes)) {
      console.log(`shape ${name}: ${shape.durationSeconds}s, max ${shape.maxRps} rps, ${shape.segmentCount} segments, ${shape.weightWindowCount} weight windows, ${JSON.stringify(shape.eventCounts)} events, seed ${shape.seed}`);
    }
    for (const warning of [...validation.warnings, ...dataset.warnings]) console.log(`warning: ${warning}`);
    for (const error of validation.errors) console.log(`error: ${error}`);
  }
  return validation.errors.length ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`validate-config: ${error.message}`);
  process.exitCode = 1;
}
