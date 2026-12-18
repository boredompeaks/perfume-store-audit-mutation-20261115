#!/usr/bin/env node
'use strict';

/**
 * plan.js - sequential run planner for matrix.yaml.
 *
 * Implements matrix.yaml run_order in order (combined_survey first,
 * checkout_admin_focus second; the `tbd` phase is skipped until decided),
 * for all five platforms, both profiles, and matrix.ramp.repeats
 * repetitions with a seeded randomized repetition order and cooldowns.
 *
 * Usage:
 *   plan.js [--plan] [--json] [--dry-run] [--out FILE]
 *           [--seed N] [--repeats N] [--warmup S] [--cooldown S]
 *           [--phase NAME] [--platform NAME]... [--profile oob|tuned]...
 *
 * Exit codes: 0 ok, 2 usage/configuration error.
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
  const opts = {
    mode: 'plan',
    seed: 20260101,
    repeats: null,
    warmup: 60,
    cooldown: 60,
    phases: [],
    platforms: [],
    profiles: [],
    out: null,
    noRandomize: false,
    matrix: path.join(bench.REPO_ROOT, 'matrix.yaml'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--plan': opts.mode = 'plan'; break;
      case '--json': opts.mode = 'json'; break;
      case '--dry-run': opts.mode = 'dry-run'; break;
      case '--out': opts.out = next(); break;
      case '--seed': opts.seed = Number(next()); break;
      case '--repeats': opts.repeats = Number(next()); break;
      case '--warmup': opts.warmup = Number(next()); break;
      case '--cooldown': opts.cooldown = Number(next()); break;
      case '--phase': opts.phases.push(next()); break;
      case '--platform': opts.platforms.push(next()); break;
      case '--profile': opts.profiles.push(next()); break;
      case '--no-randomize': opts.noRandomize = true; break;
      case '--matrix': opts.matrix = path.resolve(next()); break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

/* Deterministic PRNG so a plan can be reproduced from its recorded seed. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function shuffle(items, random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function normalizePlatforms(values) {
  if (!values.length) return [...bench.PLATFORMS];
  for (const platform of values) {
    if (!bench.PLATFORMS.includes(platform)) throw new Error(`unknown platform: ${platform}`);
  }
  return [...new Set(values)];
}

function buildPlan(opts) {
  const loaded = bench.loadYamlTolerant(opts.matrix);
  const matrix = loaded.data || {};
  const phases = (matrix.run_order || []).filter((entry) => Array.isArray(entry.families));
  if (!phases.length) throw new Error('matrix.yaml has no runnable run_order phases');
  const phaseNames = phases.map((p) => p.phase);
  // run_order is authoritative: expand it in file order (the tbd phase has no
  // families and is skipped). checkout_admin_focus must remain the second
  // runnable phase per the stated priority.
  if (phaseNames[1] && phaseNames[1] !== 'checkout_admin_focus') {
    process.stderr.write(
      `[bench] WARN: second runnable phase is "${phaseNames[1]}", expected checkout_admin_focus\n`,
    );
  }
  if (phaseNames[0] && !['combined_survey', 'combined_full'].includes(phaseNames[0])) {
    process.stderr.write(
      `[bench] WARN: first runnable phase is "${phaseNames[0]}", expected combined_survey/combined_full\n`,
    );
  }

  const repeats = opts.repeats ?? Number(matrix.ramp?.repeats ?? 3);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('repeats must be a positive integer');
  const enabledProfiles = Array.isArray(matrix.profiles_enabled)
    ? matrix.profiles_enabled
    : Array.isArray(matrix.profiles) ? matrix.profiles : ['oob', 'tuned'];
  const profiles = opts.profiles.length ? [...new Set(opts.profiles)] : [...enabledProfiles];
  for (const profile of profiles) {
    if (!['oob', 'tuned'].includes(profile)) throw new Error(`unknown profile: ${profile}`);
  }
  const platforms = normalizePlatforms(opts.platforms);
  const selectedPhases = opts.phases.length
    ? phases.filter((p) => opts.phases.includes(p.phase))
    : phases;
  if (!selectedPhases.length) throw new Error(`no phases matched: ${opts.phases.join(', ')}`);

  const rampProfiles = matrix.profiles && !Array.isArray(matrix.profiles) ? matrix.profiles : {};
  const steps = [];
  let index = 0;
  for (const phase of selectedPhases) {
    const rampProfile = typeof phase.profile === 'string' ? rampProfiles[phase.profile] : null;
    const warmupSeconds = bench.parseDuration(rampProfile?.warmup?.duration, opts.warmup);
    const cooldownSeconds = bench.parseDuration(rampProfile?.cooldown?.duration, opts.cooldown);
    // Measured portion only (post-warmup): ramp + soak, or an explicit
    // phase duration. Warm-up and cooldown are tracked separately.
    const measuredSeconds = bench.parseDuration(phase.duration, null)
      ?? (((bench.parseDuration(rampProfile?.ramp?.duration, 0) || 0) +
           (bench.parseDuration(rampProfile?.soak?.duration, 0) || 0)) || 300);
    const rateLabel = phase.rate
      || (rampProfile?.ramp
        ? `${rampProfile.ramp.from_rps}-${rampProfile.ramp.to_rps} RPS (step ${rampProfile.ramp.step || '?'})`
        : null);
    for (const platform of platforms) {
      const present = bench.adapterPresent(platform);
      for (const profile of profiles) {
        const random = mulberry32(
          (opts.seed ^ hashString(`${phase.phase}:${platform}:${profile}`)) >>> 0,
        );
        const randomize = !opts.noRandomize && matrix.ramp?.randomize_order !== false;
        const repetitions = randomize
          ? shuffle(Array.from({ length: repeats }, (_, i) => i + 1), random)
          : Array.from({ length: repeats }, (_, i) => i + 1);
        for (const repetition of repetitions) {
          index += 1;
          const id = `${phase.phase}.${platform}.${profile}.r${repetition}`;
          steps.push({
            index,
            id,
            phase: phase.phase,
            families: [...phase.families],
            rate: rateLabel,
            rate_rps_per_family: Number.parseInt(String(rateLabel || '1'), 10) || 1,
            ramp_profile: phase.profile || null,
            ramp: rampProfile || null,
            duration: phase.duration || `${measuredSeconds}s`,
            duration_seconds: measuredSeconds,
            platform,
            profile,
            repetition,
            adapter_present: present,
            status: present ? 'ready' : 'blocked',
            blocker: present
              ? null
              : `adapters/${platform} is absent; platform is N/A for this runner (never counted as a failure)`,
            warmup_seconds: warmupSeconds,
            cooldown_seconds: cooldownSeconds,
            commands: {
              deploy: `runner/bench.sh up ${platform} --profile ${profile}`,
              reset: `runner/bench.sh dataset ${platform} reset`,
              workload: `k6 run --summary-export <run-dir>/k6-summary.raw.json <harness k6 script>`,
              teardown: `runner/bench.sh down ${platform}`,
            },
          });
        }
      }
    }
  }

  return {
    schema: 'commerce-bench/plan/1',
    generated_at: new Date().toISOString(),
    matrix: {
      file: path.relative(bench.REPO_ROOT, opts.matrix),
      sha256: bench.sha256File(opts.matrix),
      repaired_prose: loaded.repaired,
    },
    seed: opts.seed,
    repeats,
    randomize_order: !opts.noRandomize && matrix.ramp?.randomize_order !== false,
    warmup_seconds: opts.warmup,
    cooldown_seconds: opts.cooldown,
    profiles,
    ramp_profiles: Object.keys(rampProfiles),
    platforms: platforms.map((platform) => ({
      platform,
      adapter_present: bench.adapterPresent(platform),
    })),
    phases: phases.map((p) => ({
      phase: p.phase,
      families: p.families,
      rate: p.rate || null,
      duration: p.duration || null,
      note: p.note || null,
      runnable: selectedPhases.some((s) => s.phase === p.phase),
    })),
    slo: matrix.slo || { p95_ms: 1000, unexpected_error_rate: 0.01, sustained_5xx: 0 },
    counts: {
      total: steps.length,
      ready: steps.filter((s) => s.status === 'ready').length,
      blocked: steps.filter((s) => s.status === 'blocked').length,
      by_phase: Object.fromEntries(
        selectedPhases.map((p) => [p.phase, steps.filter((s) => s.phase === p.phase).length]),
      ),
      by_platform: Object.fromEntries(
        platforms.map((p) => [p, steps.filter((s) => s.platform === p).length]),
      ),
    },
    steps,
  };
}

function printPlan(plan) {
  const out = [];
  out.push(`commerce-bench plan  matrix=${plan.matrix.file} (sha256 ${plan.matrix.sha256.slice(0, 12)}...)`);
  if (plan.matrix.repaired_prose) out.push('note: matrix.yaml needed prose-comment repair; see plan.matrix.repaired_prose');
  out.push(`seed=${plan.seed} repeats=${plan.repeats} warmup=${plan.warmup_seconds}s cooldown=${plan.cooldown_seconds}s`);
  out.push('');
  let phase = null;
  for (const step of plan.steps) {
    if (step.phase !== phase) {
      phase = step.phase;
      out.push(`## ${phase}  (${plan.counts.by_phase[phase]} steps)`);
    }
    const status = step.status === 'ready' ? '' : `  [BLOCKED: ${step.blocker}]`;
    out.push(
      `  ${String(step.index).padStart(2, '0')} ${step.platform.padEnd(12)} ${step.profile.padEnd(5)} ` +
        `rep ${step.repetition}  ${step.families.join(',')}  ${step.duration}${status}`,
    );
  }
  out.push('');
  out.push(`totals: ${plan.counts.total} steps, ${plan.counts.ready} ready, ${plan.counts.blocked} blocked`);
  for (const p of plan.phases) {
    if (!p.runnable) out.push(`skipped phase ${p.phase}: ${p.note || 'not selected'}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
}

function printDryRun(plan) {
  for (const step of plan.steps) {
    process.stdout.write(`# step ${step.index} ${step.id}\n`);
    if (step.status !== 'ready') {
      process.stdout.write(`# SKIP (N/A): ${step.blocker}\n`);
      continue;
    }
    process.stdout.write(`${step.commands.deploy}\n`);
    process.stdout.write(`${step.commands.reset}\n`);
    process.stdout.write(`${step.commands.workload}   # families=${step.families.join('+')} duration=${step.duration}\n`);
    process.stdout.write(`sleep ${step.cooldown_seconds}   # cooldown\n`);
    process.stdout.write(`${step.commands.teardown}\n`);
  }
}

function main(argv) {
  const opts = parseArgs(argv);
  const plan = buildPlan(opts);
  if (opts.mode === 'json') {
    const text = `${JSON.stringify(plan, null, 2)}\n`;
    if (opts.out) {
      bench.ensureDir(path.dirname(path.resolve(opts.out)));
      fs.writeFileSync(opts.out, text);
      process.stderr.write(`[bench] wrote ${opts.out}\n`);
    } else {
      process.stdout.write(text);
    }
    return;
  }
  if (opts.mode === 'dry-run') printDryRun(plan);
  else printPlan(plan);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] plan error: ${error.message}\n`);
    process.exit(2);
  }
}

module.exports = { buildPlan, parseArgs, mulberry32, hashString, shuffle };
