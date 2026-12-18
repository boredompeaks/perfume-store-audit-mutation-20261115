#!/usr/bin/env node
'use strict';

/**
 * collect.js - observability collectors for commerce-bench runs.
 *
 * Every collector writes under results/<run-id>/ and never prints secrets.
 * Credentials stay inside the database container environment; SQL is sent on
 * stdin, never on a command line.
 *
 * Subcommands:
 *   init        --run-dir DIR --platform P --profile X --phase NAME [--families a,b]
 *   resources   --run-dir DIR --platform P [--duration S] [--interval S] [--once]
 *   containers  --run-dir DIR --platform P [--once] [--samples N] [--interval S]
 *   db          --run-dir DIR --platform P --label before|after
 *   nginx       --run-dir DIR --platform P [--tail N] [--max-bytes N] [--since RFC3339]
 *   k6          --run-dir DIR --summary FILE
 *   invariants  --run-dir DIR --platform P [--table-prefix wp_]
 *   all         --run-dir DIR --platform P --summary FILE
 *
 * Every subcommand accepts --dry-run (prints the commands, changes nothing).
 * Numeric N/A sentinel is -1, matching the verdict schema's number fields.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bench = require('./lib/bench');

const CGROUP_ROOT = process.env.BENCH_CGROUP_ROOT || '/sys/fs/cgroup';
const CGROUP_LAYOUT = process.env.BENCH_CGROUP_LAYOUT || 'slice';
const SUT_CGROUP = process.env.BENCH_SUT_CGROUP || process.env.BENCH_CGROUP_PARENT || 'bench.slice';
const GENERATOR_CGROUP = process.env.BENCH_GENERATOR_CGROUP || 'benchgen.slice';
const NA = bench.NA;

// Flat cgroupfs layout (legacy) keeps per-platform names; the systemd slice
// layout has one SUT slice for whichever platform is running.
function sutCgroupPath(platform) {
  return path.join(CGROUP_ROOT, CGROUP_LAYOUT === 'slice' ? SUT_CGROUP : `bench-${platform}`);
}

function generatorCgroupPath() {
  return path.join(CGROUP_ROOT, CGROUP_LAYOUT === 'slice' ? GENERATOR_CGROUP : 'bench-generator');
}

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = /\/\*\*([\s\S]*?)\*\//.exec(text);
  if (block) process.stderr.write(`${block[1].replace(/^ \* ?/gm, '').trim()}\n`);
}

function parseOptions(argv, spec) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (spec.flags?.has(key)) {
      opts[key] = true;
    } else if (spec.values?.has(key)) {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      opts[key] = argv[i];
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (spec.required) {
    for (const key of spec.required) {
      if (opts[key] === undefined) throw new Error(`--${key} is required`);
    }
  }
  return opts;
}

function flag(opts, name) {
  return opts[name] === true;
}

function val(opts, name, fallback) {
  return opts[name] === undefined ? fallback : opts[name];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendJsonl(file, value) {
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function readFileIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function parseKeyValue(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.:-]+)\s+(\S+)$/.exec(line.trim());
    if (match) out[match[1]] = Number.isFinite(Number(match[2])) ? Number(match[2]) : match[2];
  }
  return out;
}

function parseCgroupStat(text) {
  return parseKeyValue(text);
}

function parseIoStat(text) {
  const totals = { rbytes: 0, wbytes: 0, rios: 0, wios: 0, dbytes: 0, dios: 0 };
  for (const line of String(text || '').split(/\r?\n/)) {
    for (const field of line.trim().split(/\s+/).slice(1)) {
      const match = /^(rbytes|wbytes|rios|wios|dbytes|dios)=(\d+)$/.exec(field);
      if (match) totals[match[1]] += Number(match[2]);
    }
  }
  return totals;
}

function parsePressure(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^(some|full)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const values = {};
    for (const pair of match[2].split(/\s+/)) {
      const [key, value] = pair.split('=');
      if (key) values[key] = Number(value);
    }
    out[match[1]] = values;
  }
  return out;
}

function readHostCpu() {
  const line = (readFileIfExists('/proc/stat') || '').split(/\r?\n/)[0] || '';
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  const total = fields.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const idle = (fields[3] || 0) + (fields[4] || 0);
  return { total, idle };
}

function readHostMemory() {
  const info = {};
  for (const line of (readFileIfExists('/proc/meminfo') || '').split(/\r?\n/)) {
    const match = /^(\w+):\s+(\d+)/.exec(line);
    if (match) info[match[1]] = Number(match[2]) * 1024;
  }
  const total = info.MemTotal || 0;
  const available = info.MemAvailable ?? info.MemFree ?? 0;
  return { total, available, used: total - available, pct: total ? ((total - available) / total) * 100 : null };
}

function readDiskCounters() {
  const counters = { read_bytes: 0, write_bytes: 0 };
  for (const line of (readFileIfExists('/proc/diskstats') || '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 14) continue;
    const name = fields[2];
    if (/^(loop|ram|dm-|sr)/.test(name)) continue;
    counters.read_bytes += Number(fields[5]) * 512;
    counters.write_bytes += Number(fields[9]) * 512;
  }
  return counters;
}

function readNumberFile(file) {
  const value = Number(readFileIfExists(file));
  return Number.isFinite(value) ? value : 0;
}

function readCgroupSnapshot(cgroupPath) {
  const cpu = parseCgroupStat(readFileIfExists(path.join(cgroupPath, 'cpu.stat')));
  const memoryEvents = parseCgroupStat(readFileIfExists(path.join(cgroupPath, 'memory.events')));
  const memory = {
    current: readNumberFile(path.join(cgroupPath, 'memory.current')),
    peak: readNumberFile(path.join(cgroupPath, 'memory.peak')),
    max: readNumberFile(path.join(cgroupPath, 'memory.max')),
    swap_current: readNumberFile(path.join(cgroupPath, 'memory.swap.current')),
    oom: memoryEvents.oom || 0,
    oom_kill: memoryEvents.oom_kill || 0,
    high: memoryEvents.high || 0,
    max_events: memoryEvents.max || 0,
  };
  const io = parseIoStat(readFileIfExists(path.join(cgroupPath, 'io.stat')));
  return {
    exists: fs.existsSync(cgroupPath),
    path: cgroupPath,
    cpu_usage_usec: cpu.usage_usec || 0,
    cpu_user_usec: cpu.user_usec || 0,
    cpu_system_usec: cpu.system_usec || 0,
    nr_periods: cpu.nr_periods || 0,
    nr_throttled: cpu.nr_throttled || 0,
    throttled_usec: cpu.throttled_usec || 0,
    memory,
    io,
    pids_current: readNumberFile(path.join(cgroupPath, 'pids.current')),
    pressure: {
      cpu: parsePressure(readFileIfExists(path.join(cgroupPath, 'cpu.pressure'))),
      memory: parsePressure(readFileIfExists(path.join(cgroupPath, 'memory.pressure'))),
      io: parsePressure(readFileIfExists(path.join(cgroupPath, 'io.pressure'))),
    },
  };
}

/* ------------------------------------------------------------------------- */
/* resources                                                                 */
/* ------------------------------------------------------------------------- */

function takeResourceSample({ platform, elapsed, previous }) {
  const hostCpu = readHostCpu();
  const memory = readHostMemory();
  const disk = readDiskCounters();
  let hostCpuPct = null;
  let diskDelta = { read_bytes: 0, write_bytes: 0 };
  if (previous) {
    const dTotal = hostCpu.total - previous.hostCpu.total;
    const dIdle = hostCpu.idle - previous.hostCpu.idle;
    if (dTotal > 0) hostCpuPct = 100 * (1 - dIdle / dTotal);
    diskDelta = {
      read_bytes: disk.read_bytes - previous.disk.read_bytes,
      write_bytes: disk.write_bytes - previous.disk.write_bytes,
    };
  }
  return {
    sample: {
      ts: new Date().toISOString(),
      elapsed_s: elapsed,
      host: {
        cpu_pct: hostCpuPct,
        memory_used_bytes: memory.used,
        memory_pct: memory.pct,
        disk_read_bytes_delta: diskDelta.read_bytes,
        disk_write_bytes_delta: diskDelta.write_bytes,
        pressure: {
          cpu: parsePressure(readFileIfExists('/proc/pressure/cpu')),
          memory: parsePressure(readFileIfExists('/proc/pressure/memory')),
          io: parsePressure(readFileIfExists('/proc/pressure/io')),
        },
      },
      sut: readCgroupSnapshot(sutCgroupPath(platform)),
      generator: readCgroupSnapshot(generatorCgroupPath()),
    },
    counters: { hostCpu, disk },
  };
}

function summarizeResources(samples) {
  const sutCpuPct = [];
  const genCpuPct = [];
  const memBytes = [];
  const memPct = [];
  const throttledPct = [];
  let oomKills = 0;
  let ioRead = 0;
  let ioWrite = 0;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const cur = samples[i];
    const dt = (Date.parse(cur.ts) - Date.parse(prev.ts)) / 1000;
    if (!(dt > 0)) continue;
    const sutUsage = cur.sut.cpu_usage_usec - prev.sut.cpu_usage_usec;
    const genUsage = cur.generator.cpu_usage_usec - prev.generator.cpu_usage_usec;
    // Normalize against the configured quota, never a hardcoded core count.
    const sutCpus = Number(process.env.BENCH_SUT_CPUS || 4);
    const genCpus = Number(process.env.BENCH_GENERATOR_CPUS || 2);
    sutCpuPct.push((sutUsage / 1e6 / dt / sutCpus) * 100);
    genCpuPct.push((genUsage / 1e6 / dt / genCpus) * 100);
    const dPeriods = cur.sut.nr_periods - prev.sut.nr_periods;
    const dThrottled = cur.sut.nr_throttled - prev.sut.nr_throttled;
    if (dPeriods > 0) throttledPct.push((dThrottled / dPeriods) * 100);
    ioRead += cur.sut.io.rbytes - prev.sut.io.rbytes;
    ioWrite += cur.sut.io.wbytes - prev.sut.io.wbytes;
  }
  for (const sample of samples) {
    if (sample.sut.memory.current) {
      memBytes.push(sample.sut.memory.current);
      if (sample.sut.memory.max > 0) memPct.push((sample.sut.memory.current / sample.sut.memory.max) * 100);
    }
    oomKills = Math.max(oomKills, sample.sut.memory.oom_kill || 0);
  }
  return {
    samples: samples.length,
    duration_s: samples.length > 1 ? samples[samples.length - 1].elapsed_s : 0,
    sut_cpu_pct_of_limit: bench.summarize(sutCpuPct),
    generator_cpu_pct_of_limit: bench.summarize(genCpuPct),
    sut_memory_bytes: bench.summarize(memBytes),
    sut_memory_pct_of_limit: bench.summarize(memPct),
    sut_throttled_period_pct: bench.summarize(throttledPct),
    sut_oom_kills: oomKills,
    sut_io_read_bytes: ioRead,
    sut_io_write_bytes: ioWrite,
    host_cpu_pct: bench.summarize(samples.map((s) => s.host.cpu_pct).filter((v) => v !== null)),
    host_memory_pct: bench.summarize(samples.map((s) => s.host.memory_pct).filter((v) => v !== null)),
  };
}

async function cmdResources(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  if (!platform) throw new Error('--platform is required');
  const interval = Number(val(opts, 'interval', 1));
  const once = flag(opts, 'once');
  const duration = Number(val(opts, 'duration', once ? 0 : 300));
  const outFile = path.join(runDir, 'resources.jsonl');

  if (flag(opts, 'dry-run')) {
    process.stdout.write(
      `[dry-run] sample ${once ? 'once' : `every ${interval}s for ${duration}s`} from ` +
        `${sutCgroupPath(platform)} and ${generatorCgroupPath()} ` +
        `-> ${outFile}\n`,
    );
    return;
  }
  bench.ensureDir(runDir);
  const samples = [];
  let previous = null;
  let stop = false;
  process.on('SIGINT', () => { stop = true; });
  process.on('SIGTERM', () => { stop = true; });
  const startedAt = Date.now();
  do {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const { sample, counters } = takeResourceSample({ platform, elapsed, previous });
    previous = counters;
    samples.push(sample);
    appendJsonl(outFile, sample);
    if (once || elapsed >= duration || stop) break;
    await sleep(interval * 1000);
  } while (!stop);
  const summary = summarizeResources(samples);
  bench.writeJson(path.join(runDir, 'resources-summary.json'), summary);
  process.stderr.write(`[bench] resources: ${samples.length} sample(s) -> ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* containers                                                                */
/* ------------------------------------------------------------------------- */

function projectContainers(platform) {
  const res = spawnSync(
    'docker',
    ['ps', '--filter', `label=com.docker.compose.project=bench-${platform}`, '--format', '{{.Names}}'],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function parseStatsLine(line) {
  const [name, cpu, memUsage, memPct, netIo, blockIo, pids] = line.split('\t');
  const memMatch = /^([\d.]+)\s*([KMG]i?B)\s*\/\s*([\d.]+)\s*([KMG]i?B)/.exec(memUsage || '');
  const units = { B: 1, KB: 1e3, KiB: 1024, MB: 1e6, MiB: 1024 ** 2, GB: 1e9, GiB: 1024 ** 3 };
  return {
    name,
    cpu_pct: Number.parseFloat(cpu) || 0,
    mem_used_bytes: memMatch ? Number(memMatch[1]) * (units[memMatch[2]] || 1) : null,
    mem_limit_bytes: memMatch ? Number(memMatch[3]) * (units[memMatch[4]] || 1) : null,
    mem_pct: Number.parseFloat(memPct) || 0,
    net_io: netIo || null,
    block_io: blockIo || null,
    pids: Number.parseInt(pids, 10) || 0,
  };
}

async function cmdContainers(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  if (!platform) throw new Error('--platform is required');
  const names = projectContainers(platform);
  const samples = flag(opts, 'once') ? 1 : Number(val(opts, 'samples', 1));
  const interval = Number(val(opts, 'interval', 5));
  const outFile = path.join(runDir, 'containers.jsonl');

  if (flag(opts, 'dry-run')) {
    process.stdout.write(
      `[dry-run] docker stats --no-stream --format '<template>' ${names.join(' ') || `<containers of bench-${platform}>`} -> ${outFile}\n`,
    );
    return;
  }
  bench.ensureDir(runDir);
  if (!names.length) {
    process.stderr.write(`[bench] containers: no running containers for bench-${platform}\n`);
    return;
  }
  for (let i = 0; i < samples; i += 1) {
    if (i) await sleep(interval * 1000);
    const res = spawnSync(
      'docker',
      ['stats', '--no-stream', '--format',
        '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}',
        ...names],
      { encoding: 'utf8', timeout: 30000 },
    );
    if (res.status !== 0) {
      process.stderr.write(`[bench] containers: docker stats failed (${String(res.stderr).trim()})\n`);
      return;
    }
    const ts = new Date().toISOString();
    for (const line of res.stdout.split(/\r?\n/).filter(Boolean)) {
      appendJsonl(outFile, { ts, ...parseStatsLine(line) });
    }
  }
  process.stderr.write(`[bench] containers: wrote ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* database                                                                  */
/* ------------------------------------------------------------------------- */

function findDbContainer(platform) {
  const res = spawnSync(
    'docker',
    ['ps', '--filter', `label=com.docker.compose.project=bench-${platform}`, '--format', '{{.Names}}\t{{.Image}}'],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (res.status !== 0) return null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const [name, image = ''] = line.split('\t');
    if (!name) continue;
    if (/postgres|timescale|cockroach/i.test(image)) return { name, engine: 'postgres', image };
    if (/mysql|mariadb|percona/i.test(image)) return { name, engine: 'mysql', image };
  }
  return null;
}

function findContainerByService(platform, service) {
  const res = spawnSync(
    'docker',
    ['ps', '--filter', `label=com.docker.compose.project=bench-${platform}`,
      '--filter', `label=com.docker.compose.service=${service}`, '--format', '{{.Names}}'],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (res.status !== 0) return null;
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || null;
}

function dockerExecInput(container, shellCommand, input, timeout = 60000) {
  return spawnSync('docker', ['exec', '-i', container, 'sh', '-lc', shellCommand], {
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
}

const POSTGRES_SNAPSHOT_SQL = `
SELECT json_build_object(
  'version', current_setting('server_version'),
  'database', current_database(),
  'size_bytes', pg_database_size(current_database()),
  'db', (SELECT to_jsonb(d) FROM (
          SELECT numbackends, xact_commit, xact_rollback, blks_read, blks_hit,
                 tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted,
                 deadlocks, temp_files, temp_bytes, conflicts
          FROM pg_stat_database WHERE datname = current_database()) d),
  'tables', (SELECT coalesce(json_agg(t), '[]'::json) FROM (
          SELECT relname, n_live_tup, n_dead_tup, seq_scan, idx_scan,
                 n_tup_ins, n_tup_upd, n_tup_del
          FROM pg_stat_user_tables ORDER BY relname) t),
  'bgwriter', (SELECT to_jsonb(b) FROM (
          SELECT buffers_clean, maxwritten_clean, buffers_alloc FROM pg_stat_bgwriter) b),
  'wal', (SELECT to_jsonb(w) FROM (
          SELECT wal_records, wal_fpi, wal_bytes FROM pg_stat_wal) w)
);`;

async function cmdDb(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const label = opts.label;
  if (!platform || !['before', 'after'].includes(label)) {
    throw new Error('--platform and --label before|after are required');
  }
  const target = findDbContainer(platform);
  const outFile = path.join(runDir, `db-${label}.json`);
  if (flag(opts, 'dry-run')) {
    const shape = target
      ? (target.engine === 'postgres'
        ? `docker exec -i ${target.name} sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -f -' < postgres-snapshot.sql`
        : `docker exec -i ${target.name} sh -lc 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' < mysql-snapshot.sql`)
      : 'no database container found -> N/A';
    process.stdout.write(`[dry-run] ${shape} -> ${outFile}\n`);
    return;
  }
  bench.ensureDir(runDir);
  const snapshot = {
    label,
    captured_at: new Date().toISOString(),
    engine: target?.engine || null,
    container: target?.name || null,
    status: 'ok',
    data: null,
    reason: null,
  };

  if (!target) {
    snapshot.status = 'N/A';
    snapshot.reason = `no PostgreSQL/MySQL container found in bench-${platform}`;
    bench.writeJson(outFile, snapshot);
    process.stderr.write(`[bench] db ${label}: N/A (${snapshot.reason})\n`);
    return;
  }

  if (target.engine === 'postgres') {
    const res = dockerExecInput(
      target.name,
      'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -v ON_ERROR_STOP=1 -f -',
      POSTGRES_SNAPSHOT_SQL,
    );
    if (res.status !== 0) {
      snapshot.status = 'error';
      snapshot.reason = String(res.stderr || res.error?.message || 'psql failed').slice(0, 2000);
    } else {
      try {
        snapshot.data = JSON.parse(res.stdout.trim());
      } catch (error) {
        snapshot.status = 'error';
        snapshot.reason = `could not parse psql JSON: ${error.message}`;
      }
    }
  } else {
    const status = dockerExecInput(target.name, 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"', 'SHOW GLOBAL STATUS;');
    const variables = dockerExecInput(target.name, 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"', 'SHOW GLOBAL VARIABLES;');
    const tables = dockerExecInput(
      target.name,
      'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"',
      'SELECT table_name, table_rows, data_length, index_length FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name;',
    );
    if (status.status !== 0) {
      snapshot.status = 'error';
      snapshot.reason = String(status.stderr || status.error?.message || 'mysql failed').slice(0, 2000);
    } else {
      const wanted = new Set([
        'Questions', 'Queries', 'Com_select', 'Com_insert', 'Com_update', 'Com_delete',
        'Innodb_rows_read', 'Innodb_rows_inserted', 'Innodb_rows_updated', 'Innodb_rows_deleted',
        'Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads', 'Innodb_deadlocks',
        'Slow_queries', 'Threads_connected', 'Threads_running', 'Uptime', 'Table_locks_waited',
        'Com_commit', 'Com_rollback',
      ]);
      const allStatus = parseMySqlStatus(status.stdout);
      const filtered = Object.fromEntries(Object.entries(allStatus).filter(([k]) => wanted.has(k)));
      snapshot.data = {
        status: filtered,
        variables: Object.fromEntries(
          Object.entries(parseMySqlStatus(variables.stdout)).filter(([k]) => [
            'version', 'innodb_buffer_pool_size', 'max_connections',
            'innodb_flush_log_at_trx_commit', 'sync_binlog',
          ].includes(k)),
        ),
        tables: tables.stdout
          ? tables.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
            const [name, rows, dataLength, indexLength] = line.split('\t');
            return { table: name, rows: Number(rows), data_length: Number(dataLength), index_length: Number(indexLength) };
          })
          : [],
      };
    }
  }

  bench.writeJson(outFile, snapshot);
  process.stderr.write(`[bench] db ${label}: ${snapshot.status} (${target.engine}) -> ${outFile}\n`);
}

function parseMySqlStatus(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const [key, value] = line.split('\t');
    if (!key) continue;
    out[key] = Number.isFinite(Number(value)) ? Number(value) : value;
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* nginx logs                                                                */
/* ------------------------------------------------------------------------- */

function parseNginxStatuses(text) {
  const counts = {};
  let errors = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    // combined access log: ... "GET / HTTP/1.1" 200 612 ...
    const match = /"\s+(\d{3})\s+(\d+|-)/.exec(line);
    if (match) {
      counts[match[1]] = (counts[match[1]] || 0) + 1;
    } else if (/\[(error|crit|alert|emerg)\]/.test(line)) {
      errors += 1;
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const fiveXx = Object.entries(counts).filter(([code]) => code.startsWith('5')).reduce((a, [, n]) => a + n, 0);
  return { status_counts: counts, requests: total, five_xx: fiveXx, error_lines: errors };
}

async function cmdNginx(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const tail = Number(val(opts, 'tail', 5000));
  const maxBytes = Number(val(opts, 'max-bytes', 5 * 1024 * 1024));
  const container = findContainerByService(platform, 'nginx');
  // Scope bounded logs to this run. A long-lived Nginx container accumulates
  // earlier runs (and deploy-time 502s), which would otherwise be attributed
  // to the current measurement.
  let since = val(opts, 'since', null);
  if (!since) {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(runDir, 'config.json'), 'utf8'));
      since = config.created_at || null;
    } catch { /* no config yet: fall back to the tail */ }
  }
  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] docker logs --tail ${tail}${since ? ` --since ${since}` : ''} --timestamps ${container || `<nginx container of bench-${platform}>`} -> ${path.join(runDir, 'nginx.log')}\n`);
    return;
  }
  bench.ensureDir(runDir);
  const logFile = path.join(runDir, 'nginx.log');
  if (!container) {
    fs.writeFileSync(logFile, `# no nginx container running for bench-${platform}\n`);
    bench.writeJson(path.join(runDir, 'nginx-summary.json'), { status: 'N/A', reason: 'no nginx container' });
    process.stderr.write(`[bench] nginx: N/A (no container)\n`);
    return;
  }
  const logArgs = ['logs', '--tail', String(tail), '--timestamps'];
  if (since) logArgs.push('--since', String(since));
  logArgs.push(container);
  const res = spawnSync('docker', logArgs, {
    encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024,
  });
  let text = `${res.stdout || ''}${res.stderr || ''}`;
  let truncated = false;
  if (Buffer.byteLength(text) > maxBytes) {
    text = text.slice(-maxBytes);
    truncated = true;
  }
  const header = `# nginx logs for bench-${platform} (${container}) tail=${tail} truncated=${truncated}\n`;
  fs.writeFileSync(logFile, header + text);
  bench.writeJson(path.join(runDir, 'nginx-summary.json'), {
    status: res.status === 0 ? 'ok' : 'error',
    truncated,
    ...parseNginxStatuses(text),
  });
  process.stderr.write(`[bench] nginx: ${Object.keys(parseNginxStatuses(text).status_counts).length} status codes -> ${logFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* k6 summary                                                                */
/* ------------------------------------------------------------------------- */

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return NA;
}

function normalizeK6Summary(summary) {
  if (summary && summary.p95_ms !== undefined && summary.metrics === undefined) {
    return {
      source: 'bench-step',
      offered_rps: firstNumber(summary.offered_rps),
      achieved_rps: firstNumber(summary.achieved_rps),
      p50_ms: firstNumber(summary.p50_ms),
      p95_ms: firstNumber(summary.p95_ms),
      p99_ms: firstNumber(summary.p99_ms),
      errors: summary.errors || {},
      status_counts: summary.status_counts || {},
      vus_max: firstNumber(summary.vus_max),
      dropped_iterations: firstNumber(summary.dropped_iterations),
      orders_completed: firstNumber(summary.orders_completed),
      iterations: firstNumber(summary.iterations),
      checks_failed: firstNumber(summary.checks_failed),
    };
  }
  const metrics = summary.metrics || summary || {};
  const duration = metrics.http_req_duration || {};
  const reqs = metrics.http_reqs || {};
  const failed = metrics.http_req_failed || {};
  const vusMax = metrics.vus_max || {};
  const dropped = metrics.dropped_iterations || {};
  const iterations = metrics.iterations || {};
  const checks = metrics.checks || {};
  const orders = metrics.orders_completed || metrics.checkout_completed || {};
  // The commerce-bench harness emits bench_* metrics; prefer them over k6's
  // raw HTTP metrics (which measure the adapter-driver round-trip, not the
  // platform operation, and cannot see adapter-level errors).
  const benchDuration = metrics.bench_op_duration_ms || {};
  const benchUnexpected = metrics.bench_unexpected_error_rate || {};
  const bench5xx = metrics.bench_http_5xx_rate || {};
  const benchIterations = metrics.bench_iteration || {};
  const benchOrders = metrics.bench_orders_completed || {};

  const statusCounts = {};
  for (const [key, value] of Object.entries(metrics)) {
    const match = /^http_reqs\{.*status:(\d{3}).*\}$/.exec(key);
    if (match) statusCounts[match[1]] = (statusCounts[match[1]] || 0) + (value.count || 0);
  }

  const p95 = firstNumber(benchDuration['p(95)'], duration['p(95)'], duration.p95, duration.med, duration.avg);
  const p50 = firstNumber(benchDuration.med, benchDuration['p(50)'], duration.med, duration['p(50)'], duration.avg);
  const p99 = firstNumber(benchDuration['p(99)'], duration['p(99)'], duration.p99);
  return {
    source: 'k6-summary-export',
    offered_rps: firstNumber(metrics.offered_rps?.rate),
    achieved_rps: firstNumber(benchIterations.rate, reqs.rate),
    p50_ms: p50,
    p95_ms: p95,
    p99_ms: p99,
    errors: {
      http_req_failed_rate: firstNumber(failed.rate, failed.value),
      unexpected_error_rate: firstNumber(benchUnexpected.rate, benchUnexpected.value, metrics.unexpected_error_rate?.rate, failed.rate, failed.value),
      http_5xx_rate: firstNumber(bench5xx.rate, bench5xx.value),
      checks_failed_rate: firstNumber(checks.fails && checks.passes ? checks.fails / Math.max(checks.fails + checks.passes, 1) : undefined),
    },
    status_counts: statusCounts,
    vus_max: firstNumber(vusMax.max, vusMax.value),
    dropped_iterations: firstNumber(dropped.count, dropped.value),
    orders_completed: firstNumber(benchOrders.count, orders.count, orders.value),
    iterations: firstNumber(benchIterations.count, iterations.count),
    checks_failed: firstNumber(checks.fails),
  };
}

function cmdK6(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const summaryFile = path.resolve(opts.summary);
  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] normalize ${summaryFile} -> ${path.join(runDir, 'k6-summary.json')}\n`);
    return;
  }
  const raw = bench.readJson(summaryFile);
  const normalized = normalizeK6Summary(raw);
  bench.ensureDir(runDir);
  bench.writeJson(path.join(runDir, 'k6-summary.json'), normalized);
  process.stderr.write(`[bench] k6 summary normalized -> ${path.join(runDir, 'k6-summary.json')}\n`);
}

/* ------------------------------------------------------------------------- */
/* invariants                                                                */
/* ------------------------------------------------------------------------- */

function canonicalInvariants() {
  return {
    negative_stock: NA,
    oversold_orders: NA,
    duplicate_captures: NA,
    coupon_reuse: NA,
    deadlocks: NA,
  };
}

function mergeInvariantRow(counters, metric, value) {
  const key = String(metric || '').trim();
  const number = Number(String(value).trim());
  if (!key || !Number.isFinite(number)) return;
  if (Object.prototype.hasOwnProperty.call(counters, key)) counters[key] = number;
}

function parseInvariantRows(text, orderedNames = []) {
  const counters = canonicalInvariants();
  const rows = [];
  const bareNumbers = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    if (trimmed.includes('|')) {
      const [metric, value] = trimmed.split('|');
      rows.push([metric, value]);
      mergeInvariantRow(counters, metric, value);
    } else if (trimmed.includes('\t')) {
      const [metric, value] = trimmed.split('\t');
      rows.push([metric, value]);
      mergeInvariantRow(counters, metric, value);
    } else if (/^-?\d+$/.test(trimmed)) {
      bareNumbers.push(Number(trimmed));
    }
  }
  if (bareNumbers.length && orderedNames.length) {
    orderedNames.forEach((name, i) => {
      if (i < bareNumbers.length) mergeInvariantRow(counters, name, bareNumbers[i]);
    });
  }
  return { counters, rows, bare_numbers: bareNumbers, ordered_names: orderedNames };
}

/**
 * Cumulative deadlock counter from a db-before/db-after snapshot.
 * PostgreSQL exposes pg_stat_database.deadlocks; MySQL exposes
 * Innodb_deadlocks in SHOW GLOBAL STATUS. Both are instance-lifetime counters.
 */
function deadlockCounterFromSnapshot(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !snapshot.data) return null;
  const candidates = [
    snapshot.data.db && snapshot.data.db.deadlocks,
    snapshot.data.status && snapshot.data.status.Innodb_deadlocks,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function readDeadlockBaseline(runDir) {
  const text = readFileIfExists(path.join(runDir, 'db-before.json'));
  if (!text) return null;
  try {
    return deadlockCounterFromSnapshot(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Replace a cumulative deadlock counter with the delta since the baseline.
 * A counter reset (database restart) can make the raw delta negative; the
 * meaningful per-run value is then zero. Without a baseline the raw counter
 * is kept and reported as such.
 */
function applyDeadlockDelta(counters, baseline) {
  if (!counters || !Number.isFinite(counters.deadlocks) || counters.deadlocks < 0) {
    return { raw: null, baseline: null, delta: null, available: false };
  }
  const raw = counters.deadlocks;
  if (!Number.isFinite(baseline) || baseline < 0) {
    return { raw, baseline: null, delta: null, available: false };
  }
  const delta = Math.max(0, raw - baseline);
  counters.deadlocks = delta;
  return { raw, baseline, delta, available: true };
}


async function cmdInvariants(opts) {
  const runDir = path.resolve(opts['run-dir']);
  const platform = opts.platform;
  const tablePrefix = val(opts, 'table-prefix', 'wp_');
  const sqlFile = path.join(bench.adapterDir(platform), 'invariants.sql');
  const outFile = path.join(runDir, 'invariants.json');
  if (!bench.fileExists(sqlFile)) {
    if (!flag(opts, 'dry-run')) {
      bench.ensureDir(runDir);
      bench.writeJson(outFile, { status: 'N/A', reason: `no invariants.sql for ${platform}`, counters: canonicalInvariants() });
    }
    process.stderr.write(`[bench] invariants: N/A (no invariants.sql for ${platform})\n`);
    return;
  }
  let sql = fs.readFileSync(sqlFile, 'utf8').replace(/\{\{prefix\}\}/g, tablePrefix);
  const target = findDbContainer(platform);
  const orderedNames = [...sql.matchAll(/--\s*@invariant\s+([A-Za-z_][\w]*)/g)].map((m) => m[1]);

  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] run adapters/${platform}/invariants.sql through ${target ? `${target.engine} in ${target.name}` : 'no database (N/A)'} -> ${outFile}\n`);
    return;
  }
  bench.ensureDir(runDir);
  if (!target) {
    bench.writeJson(outFile, { status: 'N/A', reason: 'no database container', counters: canonicalInvariants() });
    process.stderr.write('[bench] invariants: N/A (no database container)\n');
    return;
  }

  // WooCommerce blocks are marked with -- @invariant NAME and return one
  // scalar each; MySQL prints them in order, so the markers are the map.
  const res = target.engine === 'postgres'
    ? dockerExecInput(target.name, 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -q -A -t -F "|" -v ON_ERROR_STOP=1 -f -', sql)
    : dockerExecInput(target.name, 'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"', sql);

  if (res.status !== 0) {
    const reason = String(res.stderr || res.error?.message || 'SQL failed').slice(0, 2000);
    bench.writeJson(outFile, {
      status: 'error', engine: target.engine, container: target.name,
      reason, counters: canonicalInvariants(),
    });
    process.stderr.write(`[bench] invariants: ERROR (${reason.split('\n')[0]})\n`);
    process.exitCode = 1;
    return;
  }
  const parsed = parseInvariantRows(res.stdout, orderedNames);
  const deadlock = applyDeadlockDelta(parsed.counters, readDeadlockBaseline(runDir));
  const measured = Object.entries(parsed.counters).filter(([, v]) => v !== NA).length;
  const result = {
    status: measured >= 4 ? 'ok' : 'partial',
    engine: target.engine,
    container: target.name,
    table_prefix: target.engine === 'mysql' ? tablePrefix : null,
    counters: parsed.counters,
    deadlocks: deadlock,
    rows: parsed.rows,
    bare_numbers: parsed.bare_numbers,
    ordered_names: parsed.ordered_names,
    reason: measured >= 4 ? null : 'some canonical counters were not present in the SQL output; left as N/A (-1)',
  };
  bench.writeJson(outFile, result);
  process.stderr.write(`[bench] invariants: ${result.status} (${measured}/5 counters) -> ${outFile}\n`);
}

/* ------------------------------------------------------------------------- */
/* init / all                                                                */
/* ------------------------------------------------------------------------- */

function cmdInit(opts) {
  const runDir = path.resolve(opts['run-dir']);
  if (flag(opts, 'dry-run')) {
    process.stdout.write(`[dry-run] create ${runDir}/config.json\n`);
    return;
  }
  bench.ensureDir(runDir);
  const config = {
    platform: opts.platform,
    profile: opts.profile,
    phase: opts.phase,
    families: opts.families ? String(opts.families).split(',').filter(Boolean) : [],
    duration_seconds: opts.duration === undefined ? null : Number(opts.duration),
    created_at: new Date().toISOString(),
    cgroup: {
      sut: CGROUP_LAYOUT === 'slice' ? SUT_CGROUP : `bench-${opts.platform}`,
      generator: CGROUP_LAYOUT === 'slice' ? GENERATOR_CGROUP : 'bench-generator',
      layout: CGROUP_LAYOUT,
      root: CGROUP_ROOT,
    },
    k6_target: 'http://127.0.0.1:8080',
    na_sentinel: NA,
    secrets_recorded: false,
  };
  bench.writeJson(path.join(runDir, 'config.json'), config);
  process.stderr.write(`[bench] init: ${runDir}\n`);
}

async function main(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub || sub === '-h' || sub === '--help') { usage(); return; }
  if (sub === 'resources') {
    return cmdResources(parseOptions(rest, {
      flags: new Set(['once', 'dry-run']),
      values: new Set(['run-dir', 'platform', 'duration', 'interval']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'containers') {
    return cmdContainers(parseOptions(rest, {
      flags: new Set(['once', 'dry-run']),
      values: new Set(['run-dir', 'platform', 'samples', 'interval']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'db') {
    return cmdDb(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'label']),
      required: ['run-dir', 'platform', 'label'],
    }));
  }
  if (sub === 'nginx') {
    return cmdNginx(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'tail', 'max-bytes']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'k6') {
    return cmdK6(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'summary']),
      required: ['run-dir', 'summary'],
    }));
  }
  if (sub === 'invariants') {
    return cmdInvariants(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'table-prefix']),
      required: ['run-dir', 'platform'],
    }));
  }
  if (sub === 'init') {
    return cmdInit(parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'profile', 'phase', 'families', 'duration']),
      required: ['run-dir', 'platform', 'profile', 'phase'],
    }));
  }
  if (sub === 'all') {
    const opts = parseOptions(rest, {
      flags: new Set(['dry-run']),
      values: new Set(['run-dir', 'platform', 'summary']),
      required: ['run-dir', 'platform'],
    });
    await cmdDb({ ...opts, label: 'after' });
    await cmdNginx(opts);
    if (opts.summary) await cmdK6(opts);
    await cmdInvariants(opts);
    return;
  }
  throw new Error(`unknown subcommand: ${sub}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`[bench] collect error: ${error.message}\n`);
    process.exit(2);
  });
}

module.exports = {
  parseCgroupStat,
  parseIoStat,
  parsePressure,
  summarizeResources,
  parseStatsLine,
  parseMySqlStatus,
  parseNginxStatuses,
  parseInvariantRows,
  deadlockCounterFromSnapshot,
  readDeadlockBaseline,
  applyDeadlockDelta,
  normalizeK6Summary,
  canonicalInvariants,
};
