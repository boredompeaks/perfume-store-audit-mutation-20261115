#!/usr/bin/env node
/**
 * Validate generated adapter handle manifests without a stack.
 *
 *   node cli/validate-handles.js [manifest.json ...]
 *
 * With no arguments every adapters/<platform>/fixtures/handles.json that
 * exists is validated against the canonical vocabulary for that platform.
 * Exit code 1 if any manifest is invalid.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseHandleManifest, validateHandleManifest } from '../src/handles.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ADAPTERS = join(REPO, 'adapters');

function targets(args) {
  if (args.length) return args.map((file) => ({ file: resolve(file), platform: null }));
  if (!existsSync(ADAPTERS)) return [];
  return readdirSync(ADAPTERS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      file: join(ADAPTERS, entry.name, 'fixtures', 'handles.json'),
      platform: entry.name,
    }))
    .filter(({ file }) => existsSync(file));
}

const found = targets(process.argv.slice(2));
if (!found.length) {
  console.log('no handle manifests found (they are written by each adapter seed)');
  process.exit(0);
}

let failed = 0;
for (const { file, platform } of found) {
  try {
    const manifest = parseHandleManifest(readFileSync(file, 'utf8'), { platform });
    const result = validateHandleManifest(manifest, { platform });
    if (result.valid) {
      console.log(`ok   ${file}`);
    } else {
      failed += 1;
      console.error(`FAIL ${file}: ${result.errors.join('; ')}`);
    }
    for (const warning of result.warnings) console.warn(`warn ${file}: ${warning}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${file}: ${error.message}`);
  }
}
process.exit(failed ? 1 : 0);
