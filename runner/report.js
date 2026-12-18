#!/usr/bin/env node
'use strict';

/**
 * report.js - cross-platform comparison report.
 *
 * Reads verdict.json files (one or more run directories, or every
 * results/<run-id>/verdict.json under --results) and writes Markdown plus a
 * self-contained HTML report with simple SVG bar charts and tables.
 *
 * Repetitions are aggregated as median with min/max, per docs/FAIRNESS.md.
 * Missing or unmeasured values are printed as N/A, never as zero.
 *
 * Usage:
 *   report.js --run-dir DIR [--run-dir DIR...] [--out-dir DIR]
 *   report.js --results results/ [--out-dir DIR]
 *   report.js ... [--dry-run]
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
  const opts = { runDirs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--run-dir': opts.runDirs.push(path.resolve(next())); break;
      case '--results': opts.results = path.resolve(next()); break;
      case '--out-dir': opts.outDir = path.resolve(next()); break;
      case '--dry-run': opts.dryRun = true; break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!opts.runDirs.length && !opts.results) throw new Error('one of --run-dir or --results is required');
  return opts;
}

function discoverRunDirs(opts) {
  const dirs = new Set(opts.runDirs);
  if (opts.results) {
    if (!bench.dirExists(opts.results)) throw new Error(`results directory not found: ${opts.results}`);
    for (const entry of fs.readdirSync(opts.results, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(opts.results, entry.name);
      if (bench.fileExists(path.join(dir, 'verdict.json'))) dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

function loadVerdicts(runDirs) {
  return runDirs.map((dir) => ({ dir, verdict: bench.readJson(path.join(dir, 'verdict.json')) }));
}

/* ------------------------------------------------------------------------- */
/* aggregation                                                               */
/* ------------------------------------------------------------------------- */

function stepOf(verdict) {
  return (verdict.steps && verdict.steps[0]) || {};
}

function durationOf(entry) {
  const step = stepOf(entry.verdict);
  if (typeof step.duration_seconds === 'number' && step.duration_seconds > 0) return step.duration_seconds;
  const config = bench.readJson(path.join(entry.dir, 'config.json'), {});
  if (typeof config.duration_seconds === 'number' && config.duration_seconds > 0) return config.duration_seconds;
  return null;
}

function measured(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function ordersPerMinute(entry) {
  const step = stepOf(entry.verdict);
  const orders = step.orders_completed;
  const duration = durationOf(entry);
  if (!measured(orders) || !duration) return null;
  return (orders / duration) * 60;
}

function dbCost(entry, key) {
  const db = stepOf(entry.verdict).db;
  if (!db || !db.cost_per_order) return null;
  const value = db.cost_per_order[key];
  return measured(value) ? value : null;
}

function errorRate(entry) {
  const errors = stepOf(entry.verdict).errors || {};
  for (const key of ['unexpected_error_rate', 'http_req_failed_rate']) {
    if (measured(errors[key])) return errors[key];
  }
  return null;
}

function summarizeMeasured(values) {
  return bench.summarize(values.map((value) => (measured(value) ? value : null)));
}

function aggregate(verdicts) {
  const groups = new Map();
  for (const entry of verdicts) {
    const verdict = entry.verdict;
    const key = `${verdict.family || 'unknown'}\u0000${verdict.platform}\u0000${verdict.profile}`;
    if (!groups.has(key)) {
      groups.set(key, {
        phase: verdict.family || 'unknown',
        platform: verdict.platform,
        profile: verdict.profile,
        entries: [],
      });
    }
    groups.get(key).entries.push(entry);
  }

  return [...groups.values()]
    .sort((a, b) => a.phase.localeCompare(b.phase) || a.platform.localeCompare(b.platform) || a.profile.localeCompare(b.profile))
    .map((group) => {
      const steps = group.entries.map((entry) => stepOf(entry.verdict));
      return {
        ...group,
        repetitions: group.entries.length,
        achieved_rps: summarizeMeasured(steps.map((s) => s.achieved_rps)),
        offered_rps: summarizeMeasured(steps.map((s) => s.offered_rps)),
        p50_ms: summarizeMeasured(steps.map((s) => s.p50_ms)),
        p95_ms: summarizeMeasured(steps.map((s) => s.p95_ms)),
        p99_ms: summarizeMeasured(steps.map((s) => s.p99_ms)),
        error_rate: summarizeMeasured(group.entries.map(errorRate)),
        orders_per_min: summarizeMeasured(group.entries.map(ordersPerMinute)),
        db_transactions_per_order: summarizeMeasured(group.entries.map((e) => dbCost(e, 'transactions'))),
        db_reads_per_order: summarizeMeasured(group.entries.map((e) => dbCost(e, 'reads'))),
        db_writes_per_order: summarizeMeasured(group.entries.map((e) => dbCost(e, 'writes'))),
        invariants: {
          negative_stock: maxInvariant(group.entries, 'negative_stock'),
          oversold_orders: maxInvariant(group.entries, 'oversold_orders'),
          duplicate_captures: maxInvariant(group.entries, 'duplicate_captures'),
          coupon_reuse: maxInvariant(group.entries, 'coupon_reuse'),
          deadlocks: maxInvariant(group.entries, 'deadlocks'),
        },
        gaps: [...new Set(group.entries.flatMap((entry) => entry.verdict.capabilities_gaps || []))].sort(),
        limitations: [...new Set(group.entries.flatMap((entry) => entry.verdict.limitations || []))].sort(),
      };
    });
}

function maxInvariant(entries, key) {
  const values = entries
    .map((entry) => (entry.verdict.invariants || {})[key])
    .filter((value) => typeof value === 'number' && value >= 0);
  return values.length ? Math.max(...values) : null;
}

/* ------------------------------------------------------------------------- */
/* formatting                                                               */
/* ------------------------------------------------------------------------- */

function fmt(value, digits = 2) {
  if (value === null || value === undefined) return 'N/A';
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return 'N/A';
    if (Number.isInteger(value)) return String(value);
    return value.toFixed(digits).replace(/\.0+$/, '');
  }
  if (typeof value === 'object') return Object.keys(value).length ? JSON.stringify(value) : 'N/A';
  return String(value);
}

function fmtRate(value) {
  if (!measured(value)) return 'N/A';
  return `${(value * 100).toFixed(2)}%`;
}

function summaryCell(summary, digits = 2, formatter = fmt) {
  if (!summary || !summary.count) return 'N/A';
  return `${formatter(summary.median, digits)} (${formatter(summary.min, digits)}–${formatter(summary.max, digits)})`;
}

function mdTable(headers, rows) {
  const out = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) out.push(`| ${row.join(' | ')} |`);
  return out.join('\n');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function htmlTable(headers, rows) {
  const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('\n');
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

function svgBarChart(title, items, { unit = '', width = 640 } = {}) {
  const measuredItems = items.filter((item) => measured(item.value));
  if (!measuredItems.length) {
    return `<figure class="chart"><figcaption>${escapeHtml(title)}</figcaption><p class="na">N/A - no measured values</p></figure>`;
  }
  const max = Math.max(...measuredItems.map((item) => item.value), 1);
  const barHeight = 22;
  const gap = 8;
  const labelWidth = 220;
  const chartWidth = width - labelWidth - 90;
  const height = 34 + items.length * (barHeight + gap);
  const bars = items.map((item, i) => {
    const y = 30 + i * (barHeight + gap);
    if (!measured(item.value)) {
      return `<text x="8" y="${y + 15}" class="label">${escapeHtml(item.label)}</text>` +
        `<text x="${labelWidth + 8}" y="${y + 15}" class="na">N/A</text>`;
    }
    const w = Math.max(2, (item.value / max) * chartWidth);
    return `<text x="8" y="${y + 15}" class="label">${escapeHtml(item.label)}</text>` +
      `<rect x="${labelWidth}" y="${y + 3}" width="${w.toFixed(1)}" height="${barHeight - 6}" rx="2"></rect>` +
      `<text x="${(labelWidth + w + 6).toFixed(1)}" y="${y + 15}" class="value">${escapeHtml(fmt(item.value))}${escapeHtml(unit)}</text>`;
  }).join('\n');
  return `<figure class="chart"><figcaption>${escapeHtml(title)}</figcaption>` +
    `<svg role="img" aria-label="${escapeHtml(title)}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<style>.label{font:12px sans-serif;fill:#222}.value{font:12px sans-serif;fill:#333}.na{font:12px sans-serif;fill:#999}rect{fill:#3b6fb6}</style>` +
    `${bars}</svg></figure>`;
}

/* ------------------------------------------------------------------------- */
/* markdown                                                                  */
/* ------------------------------------------------------------------------- */

function renderMarkdown(groups, meta) {
  const lines = [];
  lines.push('# commerce-bench report');
  lines.push('');
  lines.push(`Generated: ${meta.generated_at}${meta.dry_run ? ' (dry run)' : ''}`);
  lines.push('');
  lines.push(`Runs: ${meta.run_count} verdict(s) from ${meta.platforms.join(', ') || 'no platforms'}.`);
  lines.push('');
  lines.push('Legend: `median (min-max)` across repetitions; `N/A` means not measured or not supported, and is never treated as a failure. Negative sentinel values are rendered as N/A.');
  lines.push('');

  lines.push('## Throughput (achieved RPS)');
  lines.push('');
  lines.push(mdTable(
    ['Phase', 'Platform', 'Profile', 'Reps', 'Median (min-max)'],
    groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.achieved_rps)]),
  ));
  lines.push('');

  lines.push('## Latency p95 / p99 (ms)');
  lines.push('');
  lines.push(mdTable(
    ['Phase', 'Platform', 'Profile', 'Reps', 'p95 median (min-max)', 'p99 median (min-max)'],
    groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.p95_ms), summaryCell(g.p99_ms)]),
  ));
  lines.push('');

  lines.push('## Errors');
  lines.push('');
  lines.push(mdTable(
    ['Phase', 'Platform', 'Profile', 'Reps', 'Unexpected error rate median (min-max)'],
    groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.error_rate, 4, fmtRate)]),
  ));
  lines.push('');

  lines.push('## Orders per minute');
  lines.push('');
  lines.push(mdTable(
    ['Phase', 'Platform', 'Profile', 'Reps', 'Median (min-max)'],
    groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.orders_per_min)]),
  ));
  lines.push('');

  lines.push('## DB cost per completed order');
  lines.push('');
  lines.push(mdTable(
    ['Phase', 'Platform', 'Profile', 'Reps', 'Transactions/order', 'Reads/order', 'Writes/order'],
    groups.map((g) => [
      g.phase, g.platform, g.profile, String(g.repetitions),
      summaryCell(g.db_transactions_per_order), summaryCell(g.db_reads_per_order), summaryCell(g.db_writes_per_order),
    ]),
  ));
  lines.push('');

  lines.push('## Invariants (worst observed across repetitions)');
  lines.push('');
  lines.push(mdTable(
    ['Phase', 'Platform', 'Profile', 'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'],
    groups.map((g) => [
      g.phase, g.platform, g.profile,
      fmt(g.invariants.negative_stock), fmt(g.invariants.oversold_orders),
      fmt(g.invariants.duplicate_captures), fmt(g.invariants.coupon_reuse),
      fmt(g.invariants.deadlocks),
    ]),
  ));
  lines.push('');

  lines.push('## Capability gaps');
  lines.push('');
  const gapRows = groups.filter((g) => g.gaps.length).map((g) => [g.platform, g.gaps.join('<br>')]);
  if (gapRows.length) {
    lines.push(mdTable(['Platform', 'Declared gaps (N/A, not failures)'], gapRows));
  } else {
    lines.push('No capability gaps declared in these verdicts.');
  }
  lines.push('');

  lines.push('## Limitations');
  lines.push('');
  const allLimitations = [...new Set(groups.flatMap((g) => g.limitations))].sort();
  if (allLimitations.length) {
    for (const limitation of allLimitations) lines.push(`- ${limitation}`);
  } else {
    lines.push('None recorded.');
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------------- */
/* html                                                                      */
/* ------------------------------------------------------------------------- */

function renderHtml(groups, meta) {
  const throughputItems = groups.map((g) => ({ label: `${g.platform} ${g.profile} ${g.phase}`, value: g.achieved_rps.median }));
  const p95Items = groups.map((g) => ({ label: `${g.platform} ${g.profile} ${g.phase}`, value: g.p95_ms.median }));
  const p99Items = groups.map((g) => ({ label: `${g.platform} ${g.profile} ${g.phase}`, value: g.p99_ms.median }));

  const tables = [
    ['Throughput (achieved RPS)', ['Phase', 'Platform', 'Profile', 'Reps', 'Median (min-max)'],
      groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.achieved_rps)])],
    ['Latency p95 / p99 (ms)', ['Phase', 'Platform', 'Profile', 'Reps', 'p95 median (min-max)', 'p99 median (min-max)'],
      groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.p95_ms), summaryCell(g.p99_ms)])],
    ['Errors', ['Phase', 'Platform', 'Profile', 'Reps', 'Unexpected error rate median (min-max)'],
      groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.error_rate, 4, fmtRate)])],
    ['Orders per minute', ['Phase', 'Platform', 'Profile', 'Reps', 'Median (min-max)'],
      groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.orders_per_min)])],
    ['DB cost per completed order', ['Phase', 'Platform', 'Profile', 'Reps', 'Transactions/order', 'Reads/order', 'Writes/order'],
      groups.map((g) => [g.phase, g.platform, g.profile, String(g.repetitions), summaryCell(g.db_transactions_per_order), summaryCell(g.db_reads_per_order), summaryCell(g.db_writes_per_order)])],
    ['Invariants (worst observed)', ['Phase', 'Platform', 'Profile', 'negative_stock', 'oversold_orders', 'duplicate_captures', 'coupon_reuse', 'deadlocks'],
      groups.map((g) => [g.phase, g.platform, g.profile,
        fmt(g.invariants.negative_stock), fmt(g.invariants.oversold_orders), fmt(g.invariants.duplicate_captures),
        fmt(g.invariants.coupon_reuse), fmt(g.invariants.deadlocks)])],
  ];

  const sections = tables.map(([title, headers, rows]) => `<h2>${escapeHtml(title)}</h2>\n${htmlTable(headers, rows)}`).join('\n');
  const gaps = [...new Set(groups.flatMap((g) => g.gaps))].sort();
  const limitations = [...new Set(groups.flatMap((g) => g.limitations))].sort();

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>commerce-bench report</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;color:#222;max-width:1100px;margin:2rem auto;padding:0 1rem}
h1{margin-bottom:.25rem} h2{margin-top:2rem;border-bottom:1px solid #ddd;padding-bottom:.25rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1rem}
th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f4f6f8} .meta{color:#666} .na{color:#999}
.chart{margin:1rem 0;padding:1rem;border:1px solid #eee;border-radius:6px}
figcaption{font-weight:600;margin-bottom:.5rem}
</style>
</head>
<body>
<h1>commerce-bench report</h1>
<p class="meta">Generated ${escapeHtml(meta.generated_at)}${meta.dry_run ? ' (dry run)' : ''} &middot; ${meta.run_count} verdict(s) &middot; platforms: ${escapeHtml(meta.platforms.join(', ') || 'none')}</p>
<p>Repetitions are aggregated as <strong>median (min-max)</strong>. <strong>N/A</strong> means not measured or not supported; it is never a failure. Negative sentinel values render as N/A.</p>
<h2>Throughput</h2>
${svgBarChart('Achieved RPS (median)', throughputItems, { unit: ' rps' })}
<h2>Latency</h2>
${svgBarChart('p95 latency (median, ms)', p95Items, { unit: ' ms' })}
${svgBarChart('p99 latency (median, ms)', p99Items, { unit: ' ms' })}
${sections}
<h2>Capability gaps</h2>
${gaps.length ? `<ul>${gaps.map((gap) => `<li>${escapeHtml(gap)}</li>`).join('')}</ul>` : '<p>None declared.</p>'}
<h2>Limitations</h2>
${limitations.length ? `<ul>${limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '<p>None recorded.</p>'}
</body>
</html>
`;
}

/* ------------------------------------------------------------------------- */
/* main                                                                      */
/* ------------------------------------------------------------------------- */

function main(argv) {
  const opts = parseArgs(argv);
  const runDirs = discoverRunDirs(opts);
  if (!runDirs.length) throw new Error('no verdict.json found in the given run directories');
  const verdicts = loadVerdicts(runDirs);
  const groups = aggregate(verdicts);
  const meta = {
    generated_at: new Date().toISOString(),
    run_count: verdicts.length,
    platforms: [...new Set(verdicts.map((v) => v.verdict.platform))].sort(),
    dry_run: !!opts.dryRun,
  };
  const markdown = renderMarkdown(groups, meta);
  const html = renderHtml(groups, meta);
  const outDir = opts.outDir || (runDirs.length === 1 ? runDirs[0] : path.join(bench.REPO_ROOT, 'results'));

  if (opts.dryRun) {
    process.stdout.write(`[dry-run] would write:\n  ${path.join(outDir, 'report.md')}\n  ${path.join(outDir, 'report.html')}\n`);
    process.stdout.write(`[dry-run] ${groups.length} group(s) from ${verdicts.length} verdict(s)\n`);
    return;
  }
  bench.ensureDir(outDir);
  fs.writeFileSync(path.join(outDir, 'report.md'), markdown);
  fs.writeFileSync(path.join(outDir, 'report.html'), html);
  process.stderr.write(`[bench] report -> ${path.join(outDir, 'report.md')} and report.html (${groups.length} groups)\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[bench] report error: ${error.message}\n`);
    process.exit(2);
  }
}

module.exports = { aggregate, renderMarkdown, renderHtml, fmt, fmtRate, svgBarChart, mdTable, summaryCell };
