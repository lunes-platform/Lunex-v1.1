// Static + fake-binary harness for the backup, restore, alerting and
// monitoring files in docker/.
//
// RUN (no install step, no daemon, no network, no database; needs node >= 20
// and the docker CLI with the compose plugin, used only for `docker compose
// config`):
//
//   node --test docker/tests/backup-monitoring.test.mjs
//
// backup.sh and restore.sh are executed for real against fake pg_dump /
// pg_restore / psql / aws / sleep binaries (docker/tests/fakes-backup). No
// database is touched. Their behaviour against a real Postgres and a real
// bucket has NOT been exercised by this harness.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DOCKER_DIR, REPO_ROOT, read, render } from './lib.mjs';

const PROD = 'docker-compose.prod.yml';
const FAKES = join(dirname(fileURLToPath(import.meta.url)), 'fakes-backup');
const BACKUP_SH = join(DOCKER_DIR, 'backup.sh');
const RESTORE_SH = join(DOCKER_DIR, 'restore.sh');

const mustRender = (files, opts) => {
  const r = render(files, opts);
  assert.ok(r.ok, `compose config failed for ${files.join(' + ')}:\n${r.stderr}`);
  return r.model;
};
// One `docker compose config` render of the default production model is shared
// by every assertion below (each render is a process spawn).
let prodModel;
const prodServices = () => {
  prodModel ??= mustRender([PROD]);
  return prodModel.services;
};
const netsOf = (svc) => Object.keys(svc.networks ?? {});

// ── a throw-away world for running the shell scripts ───────────────────────
function world({ without = [], flags = [], files = {}, env = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lunex-backup-'));
  const bin = join(root, 'bin');
  const fake = join(root, 'fake');
  const backups = join(root, 'backups');
  mkdirSync(bin);
  mkdirSync(fake);
  mkdirSync(backups);
  for (const f of readdirSync(FAKES)) {
    if (without.includes(f)) continue;
    copyFileSync(join(FAKES, f), join(bin, f));
    chmodSync(join(bin, f), 0o755);
  }
  for (const f of flags) writeFileSync(join(fake, f), '');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(fake, name), content);
  const baseEnv = {
    // fakes first, then only the system directories: a real aws/apk elsewhere
    // on the developer machine must not leak into the scenario.
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    FAKE: fake,
    BACKUP_DIR: backups,
    DB_HOST: 'postgres',
    DB_USER: 'lunex',
    DB_PASSWORD: 'x',
    DB_NAME: 'lunex_spot',
    S3_BUCKET: 'bucket-under-test',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    ...env,
  };
  const run = (script, args = [], extraEnv = {}) =>
    spawnSync('sh', [script, ...args], {
      env: { ...baseEnv, ...extraEnv },
      encoding: 'utf8',
      timeout: 60000,
    });
  const log = () => (existsSync(join(fake, 'log')) ? readFileSync(join(fake, 'log'), 'utf8') : '');
  const metrics = () => {
    const p = join(backups, 'metrics', 'lunex_backup.prom');
    if (!existsSync(p)) return null;
    const out = {};
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = /^([a-z_]+) (\S+)$/.exec(line);
      if (m) out[m[1]] = Number(m[2]);
    }
    return out;
  };
  const dumps = () => readdirSync(backups).filter((n) => n.startsWith('lunex_') && n.endsWith('.dump'));
  return { root, bin, fake, backups, run, log, metrics, dumps };
}

// ───────────────────────────────────────────────────────────────────────────
describe('shell scripts are syntactically valid', () => {
  for (const [name, path] of [
    ['backup.sh', BACKUP_SH],
    ['restore.sh', RESTORE_SH],
  ]) {
    it(`${name} exists and passes sh -n`, () => {
      assert.ok(existsSync(path), `${name} is missing`);
      const r = spawnSync('sh', ['-n', path], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    });
    it(`${name} fails closed (errexit, nounset, pipefail)`, () => {
      const text = read(name);
      assert.match(text, /^set -eu\b/m, 'set -eu');
      assert.match(text, /^set -o pipefail\b/m, 'set -o pipefail');
    });
  }
  it('backup.sh carries the execute bit (git mode 100755)', () => {
    assert.ok((statSync(BACKUP_SH).mode & 0o111) !== 0, 'docker/backup.sh is not executable');
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('db-backup container really runs the script on a schedule', () => {
  const svc = () => prodServices()['db-backup'];

  it('starts the daemon through sh, not through the file mode of a read-only mount', () => {
    const s = svc();
    const cmd = [...(s.entrypoint ?? []), ...(s.command ?? [])];
    assert.deepEqual(cmd.slice(0, 3), ['/bin/sh', '/backup.sh', 'daemon']);
    assert.doesNotMatch(cmd.join(' '), /chmod/);
  });

  it('does not use relative or BSD date syntax that busybox rejects', () => {
    const s = svc();
    const text = JSON.stringify([s.entrypoint, s.command]) + read('backup.sh');
    assert.doesNotMatch(text, /date[^\n"]*-d\s+\\?"(tomorrow|\$\{?[A-Z_]+\}? days ago)/);
    assert.doesNotMatch(text, /date[^\n"]*\s-v[+-]?\d*[a-zA-Z]?\b/);
  });

  it('mounts the scripts read-only and keeps backups on a named volume', () => {
    const vols = svc().volumes ?? [];
    const target = (t) => vols.find((v) => v.target === t);
    assert.equal(target('/backup.sh')?.read_only, true);
    assert.equal(target('/restore.sh')?.read_only, true);
    assert.equal(target('/backups')?.type, 'volume');
  });

  it('has egress to the object store and still reaches postgres', () => {
    const nets = netsOf(svc());
    assert.ok(nets.includes('egress_network'), `networks: ${nets}`);
    assert.ok(nets.includes('internal_network'), `networks: ${nets}`);
  });

  it('declares the retention, minimum-size and encryption knobs explicitly', () => {
    const e = svc().environment;
    for (const k of [
      'BACKUP_RETENTION_DAYS',
      'BACKUP_S3_RETENTION_DAYS',
      'BACKUP_S3_MIN_KEEP',
      'BACKUP_MIN_BYTES',
      'BACKUP_S3_SSE',
    ]) {
      assert.ok(k in e, `${k} missing from db-backup environment`);
    }
  });

  it('still requires the bucket and credentials (off-host backups are mandatory)', () => {
    for (const name of ['BACKUP_S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) {
      const r = render([PROD], { omit: [name] });
      assert.equal(r.ok, false, `rendering without ${name} must fail`);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('backup.sh', () => {
  it('writes a verified custom-format archive, uploads it encrypted and records success', () => {
    const w = world();
    const r = w.run(BACKUP_SH, ['run']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const log = w.log();
    assert.match(log, /pg_dump .*-Fc/);
    assert.match(log, /pg_restore --list/);
    assert.match(log, /aws s3 cp .* s3:\/\/bucket-under-test\/postgres-backups\/lunex_\d{8}_\d{6}\.dump/);
    assert.match(log, /--sse AES256/);
    assert.match(log, /aws s3api head-object/);
    assert.equal(w.dumps().length, 1);
    const m = w.metrics();
    assert.equal(m.lunex_backup_last_run_success, 1);
    assert.ok(m.lunex_backup_last_success_timestamp_seconds > 1.7e9);
    assert.ok(m.lunex_backup_last_size_bytes >= 20000);
    assert.equal(m.lunex_backup_last_offsite_verified, 1);
  });

  it('dumps to a file, never through a pipe that could mask a pg_dump failure', () => {
    const text = read('backup.sh');
    assert.doesNotMatch(text, /pg_dump[^\n]*\|\s*gzip/);
    assert.match(text, /pg_dump[\s\S]{0,400}-f\s/);
  });

  it('a pg_dump that fails mid-way exits non-zero, uploads nothing and leaves no archive', () => {
    const w = world({ flags: ['pg_dump_partial'] });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(w.log(), /aws s3 cp/);
    assert.equal(w.dumps().length, 0);
    assert.equal(readdirSync(w.backups).filter((n) => n.includes('partial')).length, 0);
    const m = w.metrics();
    assert.equal(m.lunex_backup_last_run_success, 0);
    assert.equal(m.lunex_backup_last_success_timestamp_seconds, 0);
  });

  it('an archive below the minimum size is rejected before upload', () => {
    const w = world({ files: { dump_size: '10' } });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /too small|minimum/i);
    assert.doesNotMatch(w.log(), /aws s3 cp/);
    assert.equal(w.metrics().lunex_backup_last_run_success, 0);
  });

  it('an archive pg_restore cannot list is rejected before upload', () => {
    const w = world({ flags: ['toc_fail'] });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(w.log(), /aws s3 cp/);
    assert.equal(w.dumps().length, 0);
  });

  it('an archive with no table data is rejected before upload', () => {
    const w = world({ flags: ['toc_no_data'] });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /table data/i);
    assert.doesNotMatch(w.log(), /aws s3 cp/);
  });

  it('an upload whose remote size differs from the local archive is a failure', () => {
    const w = world({ flags: ['head_mismatch'] });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /size/i);
    const m = w.metrics();
    assert.equal(m.lunex_backup_last_run_success, 0);
    assert.equal(m.lunex_backup_last_success_timestamp_seconds, 0);
  });

  it('a failed upload is a failure and does not record success', () => {
    const w = world({ flags: ['upload_fail'] });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.equal(w.metrics().lunex_backup_last_run_success, 0);
  });

  it('keeps the previous success timestamp when a later run fails', () => {
    const w = world();
    assert.equal(w.run(BACKUP_SH, ['run']).status, 0);
    const before = w.metrics().lunex_backup_last_success_timestamp_seconds;
    writeFileSync(join(w.fake, 'pg_dump_fail'), '');
    assert.notEqual(w.run(BACKUP_SH, ['run']).status, 0);
    const m = w.metrics();
    assert.equal(m.lunex_backup_last_run_success, 0);
    assert.equal(m.lunex_backup_last_success_timestamp_seconds, before);
  });

  it('refuses to run without a bucket unless local-only is explicit', () => {
    const w = world({ env: { S3_BUCKET: '' } });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /S3_BUCKET/);
    assert.doesNotMatch(w.log(), /pg_dump/);
    assert.equal(w.metrics().lunex_backup_last_run_success, 0);
  });

  it('local-only mode succeeds without upload and says the archive is not off-host', () => {
    const w = world({ env: { S3_BUCKET: '', BACKUP_ALLOW_LOCAL_ONLY: 'true' } });
    const r = w.run(BACKUP_SH, ['run']);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(w.log(), /aws /);
    assert.equal(w.metrics().lunex_backup_last_offsite_verified, 0);
  });

  it('fails clearly when the aws client is missing and cannot be installed', () => {
    const w = world({ without: ['aws'] });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /aws/i);
    assert.doesNotMatch(w.log(), /pg_dump/);
  });

  it('prunes local archives past retention only after a successful run', () => {
    const w = world();
    const old = join(w.backups, 'lunex_20200101_010000.dump');
    writeFileSync(old, 'old');
    const past = new Date(Date.now() - 20 * 86400 * 1000);
    utimesSync(old, past, past);

    writeFileSync(join(w.fake, 'pg_dump_fail'), '');
    assert.notEqual(w.run(BACKUP_SH, ['run']).status, 0);
    assert.ok(existsSync(old), 'a failed run must not prune anything');

    // clear the failure flag by building a fresh world sharing the same dir
    const ok = world({ env: { BACKUP_DIR: w.backups } });
    assert.equal(ok.run(BACKUP_SH, ['run']).status, 0);
    assert.equal(existsSync(old), false, 'old archive should be pruned after success');
    assert.equal(w.dumps().length, 1);
  });

  it('prunes remote archives by the date in the name, never the newest N', () => {
    const ymd = (daysAgo) => {
      const d = new Date(Date.now() - daysAgo * 86400 * 1000);
      return d.toISOString().slice(0, 10).replaceAll('-', '');
    };
    const names = [60, 45, 40, 5, 4, 3, 2, 1].map((n) => `lunex_${ymd(n)}_010000.dump`);
    const listing = names.map((n) => `2026-01-01 01:00:00      20005 ${n}`).join('\n') + '\nunrelated.txt\n';
    const w = world({
      files: { s3_listing: listing },
      env: { BACKUP_S3_RETENTION_DAYS: '30', BACKUP_S3_MIN_KEEP: '3' },
    });
    const r = w.run(BACKUP_SH, ['run']);
    assert.equal(r.status, 0, r.stderr);
    const removed = [...w.log().matchAll(/aws s3 rm \S+\/(\S+)/g)].map((m) => m[1]).sort();
    assert.deepEqual(removed, names.slice(0, 3).sort());
  });

  it('never prunes remotely when the minimum-keep floor would be violated', () => {
    const ymd = (daysAgo) =>
      new Date(Date.now() - daysAgo * 86400 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
    const names = [90, 80].map((n) => `lunex_${ymd(n)}_010000.dump`);
    const w = world({
      files: { s3_listing: names.map((n) => `2026-01-01 01:00:00      20005 ${n}`).join('\n') + '\n' },
      env: { BACKUP_S3_RETENTION_DAYS: '30', BACKUP_S3_MIN_KEEP: '7' },
    });
    assert.equal(w.run(BACKUP_SH, ['run']).status, 0);
    assert.doesNotMatch(w.log(), /aws s3 rm/);
  });

  it('passes a custom endpoint and KMS key through when configured', () => {
    const w = world({
      env: {
        BACKUP_S3_ENDPOINT_URL: 'https://objects.example.test',
        BACKUP_S3_SSE: 'aws:kms',
        BACKUP_S3_KMS_KEY_ID: 'key-under-test',
      },
    });
    assert.equal(w.run(BACKUP_SH, ['run']).status, 0);
    const log = w.log();
    assert.match(log, /aws --endpoint-url https:\/\/objects\.example\.test s3 cp/);
    assert.match(log, /--sse aws:kms --sse-kms-key-id key-under-test/);
  });

  it('rejects an unknown encryption mode', () => {
    const w = world({ env: { BACKUP_S3_SSE: 'none' } });
    const r = w.run(BACKUP_SH, ['run']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /BACKUP_S3_SSE/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('backup scheduler', () => {
  const at = (hh, mm, ss = 0) => String(Date.UTC(2026, 10, 13, hh, mm, ss) / 1000);

  it('computes the wait until the next 01:00 UTC with epoch arithmetic', () => {
    const w = world();
    const wait = (epoch, extra = {}) => {
      const r = w.run(BACKUP_SH, ['next-sleep'], { BACKUP_NOW_EPOCH: epoch, ...extra });
      assert.equal(r.status, 0, r.stderr);
      return Number(r.stdout.trim());
    };
    assert.equal(wait(at(0, 30)), 1800);
    assert.equal(wait(at(1, 0)), 86400);
    assert.equal(wait(at(1, 0, 1)), 86399);
    assert.equal(wait(at(23, 0)), 7200);
    assert.equal(wait(at(23, 0), { BACKUP_HOUR_UTC: '3' }), 14400);
  });

  it('rejects an invalid schedule hour instead of looping', () => {
    const w = world();
    const r = w.run(BACKUP_SH, ['next-sleep'], { BACKUP_HOUR_UTC: '25' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /BACKUP_HOUR_UTC/);
  });

  const sleeps = (w) => [...w.log().matchAll(/^sleep (\S*)$/gm)].map((m) => m[1]);

  it('runs a catch-up backup at start when none succeeded recently, then sleeps to the next slot', () => {
    const w = world();
    const r = w.run(BACKUP_SH, ['daemon'], { BACKUP_NOW_EPOCH: at(12, 0), BACKUP_MAX_CYCLES: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(w.log(), /aws s3 cp/);
    assert.equal(sleeps(w)[0], String(13 * 3600));
  });

  it('does not back up again at start when the last success is recent', () => {
    const w = world();
    assert.equal(w.run(BACKUP_SH, ['run']).status, 0);
    writeFileSync(join(w.fake, 'log'), '');
    const now = String(Math.floor(Date.now() / 1000));
    const r = w.run(BACKUP_SH, ['daemon'], { BACKUP_NOW_EPOCH: now, BACKUP_MAX_CYCLES: '1' });
    assert.equal(r.status, 0, r.stderr);
    // one scheduled cycle runs after the (faked) sleep; the start-up one did not
    assert.equal([...w.log().matchAll(/pg_dump/g)].length, 1);
  });

  it('after a failure waits the retry interval and never spins without sleeping', () => {
    const w = world({ flags: ['pg_dump_fail'] });
    const r = w.run(BACKUP_SH, ['daemon'], {
      BACKUP_NOW_EPOCH: at(12, 0),
      BACKUP_MAX_CYCLES: '3',
      BACKUP_RETRY_SECONDS: '900',
    });
    assert.equal(r.status, 0, r.stderr);
    const s = sleeps(w);
    assert.ok(s.length >= 3, `expected a sleep after every attempt, got ${s}`);
    for (const v of s) assert.ok(Number(v) >= 60, `sleep ${v} is too short`);
    assert.equal(s[0], '900');
  });

  it('never calls sleep with a value below one minute even when configured lower', () => {
    const w = world({ flags: ['pg_dump_fail'] });
    w.run(BACKUP_SH, ['daemon'], {
      BACKUP_NOW_EPOCH: at(12, 0),
      BACKUP_MAX_CYCLES: '2',
      BACKUP_RETRY_SECONDS: '0',
    });
    for (const v of sleeps(w)) assert.ok(Number(v) >= 60, `sleep ${v}`);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('restore.sh', () => {
  const archive = (w) => {
    const p = join(w.root, 'sample.dump');
    writeFileSync(p, 'PGDMP' + 'x'.repeat(20000));
    return p;
  };
  const renv = { RESTORE_DB_HOST: 'scratch-db', RESTORE_DB_USER: 'postgres', RESTORE_DB_PASSWORD: 'x' };

  it('restores a verified archive into a scratch database and reports row counts', () => {
    const w = world({ env: renv });
    const r = w.run(RESTORE_SH, [archive(w)]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const log = w.log();
    assert.match(log, /pg_restore --list/);
    assert.match(log, /CREATE DATABASE "lunex_restore_check"/);
    assert.match(log, /pg_restore .*--exit-on-error/);
    assert.match(r.stdout, /RESTORE DRILL OK/);
    assert.match(r.stdout, /"Order"/);
  });

  it('refuses the production database host and name by default', () => {
    const w = world({ env: { ...renv, RESTORE_DB_HOST: 'postgres' } });
    const r = w.run(RESTORE_SH, [archive(w)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /production/i);
    assert.doesNotMatch(w.log(), /CREATE DATABASE/);

    const w2 = world({ env: { ...renv, RESTORE_DB_NAME: 'lunex_spot' } });
    const r2 = w2.run(RESTORE_SH, [archive(w2)]);
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /production/i);
  });

  it('refuses an unreadable archive before touching the target', () => {
    const w = world({ env: renv, flags: ['toc_fail'] });
    const r = w.run(RESTORE_SH, [archive(w)]);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(w.log(), /CREATE DATABASE/);
  });

  it('fails when the target database already exists', () => {
    const w = world({ env: renv, flags: ['db_exists'] });
    const r = w.run(RESTORE_SH, [archive(w)]);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /RESTORE DRILL OK/);
  });

  it('fails when a restore error occurs or an expected table is missing', () => {
    const w = world({ env: renv, flags: ['restore_fail'] });
    assert.notEqual(w.run(RESTORE_SH, [archive(w)]).status, 0);
    const w2 = world({ env: renv, flags: ['missing_table'] });
    const r2 = w2.run(RESTORE_SH, [archive(w2)]);
    assert.notEqual(r2.status, 0);
    assert.doesNotMatch(r2.stdout, /RESTORE DRILL OK/);
  });

  it('requires an explicit target host and prints usage on request', () => {
    const w = world({ env: { RESTORE_DB_HOST: '' } });
    const r = w.run(RESTORE_SH, [archive(w)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /RESTORE_DB_HOST/);
    const h = w.run(RESTORE_SH, ['help']);
    assert.equal(h.status, 0);
    assert.match(h.stdout, /runbook/i);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('alertmanager', () => {
  const svc = () => prodServices().alertmanager;
  const cfg = () => read('alertmanager.yml');

  it('has egress to Slack, PagerDuty, SMTP and the dead-man endpoint', () => {
    assert.ok(netsOf(svc()).includes('egress_network'), `networks: ${netsOf(svc())}`);
  });

  it('references no template that does not exist', () => {
    const text = cfg();
    assert.doesNotMatch(text, /^templates:/m, 'no template files are shipped; use inline text');
    for (const m of text.matchAll(/\{\{\s*template\s+"([^"]+)"/g)) {
      assert.match(m[1], /\.default\./, `template ${m[1]} is not a built-in`);
    }
  });

  it('every route receiver is defined and a dead-man heartbeat is routed first', () => {
    const text = cfg();
    const receivers = new Set([...text.matchAll(/^ {2}- name: '([^']+)'/gm)].map((m) => m[1]));
    for (const m of text.matchAll(/receiver: '([^']+)'/g)) {
      assert.ok(receivers.has(m[1]), `receiver ${m[1]} is not defined`);
    }
    const firstRoute = /routes:\s*\n(?:\s*#.*\n)*\s*- match:\s*\n\s*alertname: Watchdog\s*\n\s*receiver: 'deadman'/;
    assert.match(text, firstRoute, 'Watchdog must be the first route');
    assert.match(text, /webhook_configs:\s*\n\s*- url: '\$\{DEADMAN_WEBHOOK_URL\}'/);
  });

  it('receivers are fed only from variables the container is given', () => {
    const vars = new Set([...cfg().matchAll(/\$\{([A-Z_]+)\}/g)].map((m) => m[1]));
    const env = svc().environment;
    for (const v of vars) assert.ok(v in env, `${v} is used by alertmanager.yml but not passed to the container`);
    assert.ok(vars.has('DEADMAN_WEBHOOK_URL'));
  });

  // The entrypoint is taken from the rendered compose model and run with its
  // three absolute paths redirected into a temp dir and the alertmanager binary
  // replaced by a stub that prints its arguments.
  const runEntrypoint = (envOverrides) => {
    const s = svc();
    // `compose config` prints the model with `$` re-escaped as `$$`; the engine
    // un-escapes it when it creates the container, so do the same here.
    const script = s.entrypoint[2]?.replaceAll('$$', () => '$');
    assert.ok(script, 'alertmanager entrypoint script not found');
    const dir = mkdtempSync(join(tmpdir(), 'lunex-am-'));
    const template = join(dir, 'template.yml');
    const out = join(dir, 'rendered.yml');
    const stub = join(dir, 'alertmanager');
    writeFileSync(template, cfg());
    writeFileSync(stub, '#!/bin/sh\necho "STARTED $*"\n');
    chmodSync(stub, 0o755);
    const patched = script
      .replaceAll('/etc/alertmanager/alertmanager.yml.template', template)
      .replaceAll('/tmp/alertmanager.yml', out)
      .replaceAll('/bin/alertmanager', stub);
    for (const p of [template, out, stub]) assert.ok(patched.includes(p), `entrypoint no longer uses a path replaced by the test: ${p}`);
    const base = {
      SLACK_WEBHOOK_OPS: 'https://hooks.example.test/ops',
      SLACK_WEBHOOK_CRITICAL: 'https://hooks.example.test/crit',
      SLACK_WEBHOOK_SECURITY: 'https://hooks.example.test/sec',
      ALERT_EMAIL_OPS: 'ops@example.test',
      SMTP_HOST: 'smtp.example.test',
      SMTP_USER: 'user',
      SMTP_PASSWORD: 'secret',
      PAGERDUTY_ROUTING_KEY: 'routingkey',
      DEADMAN_WEBHOOK_URL: 'https://ping.example.test/uuid',
    };
    const r = spawnSync('sh', ['-c', patched], {
      env: { PATH: '/usr/bin:/bin', ...base, ...envOverrides },
      encoding: 'utf8',
    });
    return { r, rendered: existsSync(out) ? readFileSync(out, 'utf8') : '' };
  };

  it('renders every variable and starts alertmanager when all are set', () => {
    const { r, rendered } = runEntrypoint({});
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /STARTED --config\.file=/);
    assert.doesNotMatch(rendered, /\$\{/);
    assert.match(rendered, /https:\/\/ping\.example\.test\/uuid/);
  });

  for (const name of [
    'SLACK_WEBHOOK_OPS',
    'SLACK_WEBHOOK_CRITICAL',
    'SLACK_WEBHOOK_SECURITY',
    'PAGERDUTY_ROUTING_KEY',
    'DEADMAN_WEBHOOK_URL',
    'ALERT_EMAIL_OPS',
    'SMTP_USER',
    'SMTP_PASSWORD',
  ]) {
    it(`an empty ${name} stops the container with a message naming it`, () => {
      const { r } = runEntrypoint({ [name]: '' });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, new RegExp(name));
      assert.doesNotMatch(r.stdout, /STARTED/);
    });
  }

  it('lists every missing variable at once', () => {
    const { r } = runEntrypoint({ SLACK_WEBHOOK_OPS: '', PAGERDUTY_ROUTING_KEY: '' });
    assert.match(r.stderr, /SLACK_WEBHOOK_OPS/);
    assert.match(r.stderr, /PAGERDUTY_ROUTING_KEY/);
  });

  it('rejects a value the substitution cannot carry safely', () => {
    for (const bad of ['a|b', 'a&b', 'a\\b']) {
      const { r } = runEntrypoint({ SLACK_WEBHOOK_OPS: `https://x.test/${bad}` });
      assert.notEqual(r.status, 0, bad);
      assert.match(r.stderr, /SLACK_WEBHOOK_OPS/);
      assert.doesNotMatch(r.stdout, /STARTED/);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('prometheus scrape and probe configuration', () => {
  const prom = () => read('prometheus.yml');
  const blackbox = () => read('blackbox-exporter.yml');
  const jobBlocks = () => prom().split(/\n {2}- job_name: /).slice(1);
  const jobName = (b) => b.split('\n')[0].trim();

  it('internal http probes use a module that does not require TLS', () => {
    const b = jobBlocks().find((x) => jobName(x) === 'internal_http_probe');
    assert.ok(b, 'internal_http_probe job missing');
    const mod = /module: \[([a-z0-9_]+)\]/.exec(b)?.[1];
    assert.ok(mod, 'no module on internal_http_probe');
    const bb = blackbox();
    const def = new RegExp(`^ {2}${mod}:\\n((?: {4}.*\\n| *\\n)+)`, 'm').exec(bb);
    assert.ok(def, `blackbox module ${mod} is not defined`);
    assert.doesNotMatch(def[1], /fail_if_not_ssl:\s*true/);
    for (const m of b.matchAll(/- (https?):\/\//g)) assert.equal(m[1], 'http', 'plain module probes http targets only');
  });

  it('public probes keep requiring TLS', () => {
    const b = jobBlocks().find((x) => jobName(x) === 'http_probe');
    const mod = /module: \[([a-z0-9_]+)\]/.exec(b)[1];
    const def = new RegExp(`^ {2}${mod}:\\n((?: {4}.*\\n| *\\n)+)`, 'm').exec(blackbox());
    assert.match(def[1], /fail_if_not_ssl:\s*true/);
  });

  it('every probe job module exists in the blackbox config', () => {
    const defined = new Set([...blackbox().matchAll(/^ {2}([a-z0-9_]+):\s*$/gm)].map((m) => m[1]));
    for (const b of jobBlocks()) {
      const m = /module: \[([a-z0-9_]+)\]/.exec(b);
      if (m) assert.ok(defined.has(m[1]), `${jobName(b)} uses undefined module ${m[1]}`);
    }
  });

  it('every static scrape target names a compose service on a network prometheus is on', () => {
    const services = prodServices();
    const promNets = new Set(netsOf(services.prometheus));
    const text = prom();
    assert.doesNotMatch(text, /host\.docker\.internal/);
    for (const b of jobBlocks()) {
      if (/metrics_path: \/probe/.test(b)) continue; // targets are probed, not scraped
      for (const m of b.matchAll(/targets: \['([^':]+):(\d+)'\]/g)) {
        const host = m[1];
        if (host === 'localhost') continue;
        const target = services[host];
        assert.ok(target, `${jobName(b)}: target host ${host} is not a compose service`);
        assert.ok(netsOf(target).some((n) => promNets.has(n)), `${jobName(b)}: ${host} shares no network with prometheus`);
      }
    }
    for (const m of text.matchAll(/replacement: ([a-z0-9-]+):\d+/g)) {
      assert.ok(services[m[1]], `relabel target ${m[1]} is not a compose service`);
    }
  });

  it('probe targets that name internal services use services that exist', () => {
    const services = prodServices();
    for (const m of prom().matchAll(/- https?:\/\/([a-z0-9-]+):\d+/g)) {
      assert.ok(services[m[1]], `probe target ${m[1]} is not a compose service`);
    }
  });

  it('host metrics come from a node-exporter service that also exposes the backup textfile metrics', () => {
    const s = prodServices()['node-exporter'];
    assert.ok(s, 'node-exporter service missing');
    assert.ok(netsOf(s).includes('internal_network'));
    assert.deepEqual(netsOf(s).filter((n) => n === 'egress_network' || n === 'public_network'), []);
    const cmd = (s.command ?? []).join(' ');
    assert.match(cmd, /--path\.rootfs=\/host/);
    assert.match(cmd, /--collector\.textfile\.directory=\/var\/lib\/lunex-backup\/metrics/);
    const vols = s.volumes ?? [];
    assert.ok(vols.some((v) => v.target === '/var/lib/lunex-backup' && v.read_only === true), 'backup volume not mounted read-only');
    assert.ok(vols.some((v) => v.target === '/host' && v.read_only === true), 'rootfs not mounted read-only');
    assert.ok(/job_name: node_exporter\b[\s\S]*?node-exporter:9100/.test(prom()));
  });

  it('alertmanager is scraped', () => {
    assert.ok(jobBlocks().some((b) => jobName(b) === 'alertmanager' && /alertmanager:9093/.test(b)));
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('alert rules', () => {
  const rules = () => read('alert-rules.yml');
  const alerts = () =>
    rules()
      .split(/\n {6}- alert: /)
      .slice(1)
      .map((b) => ({
        name: b.split('\n')[0].trim(),
        expr: (/expr: \|?\s*\n?([\s\S]*?)\n {8}(?:for|labels):/.exec(b) ?? [])[1] ?? '',
        severity: /severity: (\w+)/.exec(b)?.[1],
        body: b,
      }));
  const byName = (n) => alerts().find((a) => a.name === n);

  it('has a dead-man heartbeat that always fires', () => {
    const a = byName('Watchdog');
    assert.ok(a, 'Watchdog alert missing');
    assert.match(a.expr, /vector\(1\)/);
  });

  it('backup failure and staleness are critical', () => {
    for (const n of ['DatabaseBackupFailed', 'DatabaseBackupMetricMissing', 'BackupLastRunFailed', 'BackupArchiveNotOffsite']) {
      const a = byName(n);
      assert.ok(a, `${n} missing`);
      assert.equal(a.severity, 'critical', n);
    }
  });

  it('every job selector refers to a job defined in prometheus.yml', () => {
    const jobs = new Set([...read('prometheus.yml').matchAll(/- job_name: ([a-z_]+)/g)].map((m) => m[1]));
    for (const m of rules().matchAll(/job(?:=|=~)"([^"]+)"/g)) {
      for (const j of m[1].split('|')) assert.ok(jobs.has(j), `rule refers to unknown job ${j}`);
    }
    for (const m of rules().matchAll(/job!~"([^"]+)"/g)) {
      for (const j of m[1].split('|')) assert.ok(jobs.has(j), `rule excludes unknown job ${j}`);
    }
  });

  it('every probe_success rule matches an instance that a probe job actually targets', () => {
    const prom = read('prometheus.yml');
    for (const m of rules().matchAll(/probe_success\{[^}]*instance="([^"]+)"/g)) {
      assert.ok(prom.includes(`- ${m[1]}`), `no probe target ${m[1]}`);
    }
  });

  it('only uses metrics that something in the repo exports', () => {
    const known = new Set();
    // application metrics: every lunex_* name in spot-api/src (tests excluded)
    const walk = (dir) => {
      for (const n of readdirSync(dir)) {
        if (n === '__tests__' || n === 'node_modules') continue;
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !/\.test\.ts$/.test(p)) {
          for (const m of readFileSync(p, 'utf8').matchAll(/\b(lunex_[a-z0-9_]+)\b/g)) known.add(m[1]);
        }
      }
    };
    walk(join(REPO_ROOT, 'spot-api', 'src'));
    // custom postgres-exporter queries: <query name>_<metric>
    const q = read('postgres-exporter-queries.yml');
    let ns = '';
    for (const line of q.split('\n')) {
      const top = /^([a-z_]+):\s*$/.exec(line);
      if (top) ns = top[1];
      const metric = /^ {4}- ([a-z_]+):\s*$/.exec(line);
      if (metric && ns) known.add(`${ns}_${metric[1]}`);
    }
    // backup textfile metrics written by backup.sh
    for (const m of read('backup.sh').matchAll(/\b(lunex_backup_[a-z_]+)\b/g)) known.add(m[1]);
    // standard exporters
    for (const n of [
      'up',
      'pg_up',
      'redis_up',
      'redis_memory_used_bytes',
      'redis_memory_max_bytes',
      'nginx_up',
      'node_cpu_seconds_total',
      'node_memory_MemAvailable_bytes',
      'node_memory_MemTotal_bytes',
      'node_filesystem_avail_bytes',
      'node_filesystem_size_bytes',
      'node_textfile_scrape_error',
      'probe_success',
      'probe_ssl_earliest_cert_expiry',
      'alertmanager_notifications_failed_total',
      'prometheus_notifications_dropped_total',
      'prometheus_rule_evaluation_failures_total',
    ]) {
      known.add(n);
    }
    const unknown = new Set();
    for (const a of alerts()) {
      const expr = a.expr.replace(/"[^"]*"/g, '""');
      for (const m of expr.matchAll(/\b((?:lunex|node|probe|pg|redis|nginx|alertmanager|prometheus)_[a-zA-Z0-9_]+)\b/g)) {
        const name = m[1];
        const base = name.replace(/_(count|bucket|sum)$/, '');
        if (!known.has(name) && !known.has(base)) unknown.add(`${a.name}: ${name}`);
      }
    }
    assert.deepEqual([...unknown], []);
  });

  it('does not define rules over the metrics the API does not export yet', () => {
    const text = rules();
    for (const absent of [
      'lunex_relayer_free_balance',
      'lunex_vault_reconciliation_divergence',
      'lunex_indexer_lag_blocks',
      'lunex_oldest_pending_settlement_age_seconds',
      'lunex_emergency_paused',
      'lunex_spot_paused',
    ]) {
      assert.doesNotMatch(text, new RegExp(absent), `${absent} is not exported yet`);
    }
  });

  it('covers every scrape target with an up == 0 rule', () => {
    const generic = byName('ScrapeTargetDown');
    assert.ok(generic, 'ScrapeTargetDown missing');
    assert.match(generic.expr, /up\{[^}]*\} == 0/);
    assert.equal(generic.severity, 'critical');
  });

  it('alerts when the public endpoints stop answering and when notifications fail', () => {
    assert.match(byName('PublicEndpointDown')?.expr ?? '', /probe_success\{job="http_probe"\} == 0/);
    assert.match(byName('AlertmanagerNotificationsFailing')?.expr ?? '', /alertmanager_notifications_failed_total/);
  });

  it('every alert carries a runbook annotation that points at an existing file', () => {
    for (const a of alerts()) {
      const m = /runbook: '([^']+)'/.exec(a.body);
      if (!m) continue; // Watchdog has none by design
      assert.ok(existsSync(join(REPO_ROOT, m[1])), `${a.name}: ${m[1]} does not exist`);
    }
  });
});
