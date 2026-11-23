// Static + hermetic checks of the release path: the VPS deploy wrapper, its ssh
// forced command, the TLS bootstrap, the frontend image build contract and the
// deploy workflow.
//
// RUN (node >= 20; needs bash, jq, awk and the docker CLI for `compose config`;
// no daemon, no network, no real repository):
//
//   node --test docker/tests/deploy.test.mjs
//
// The wrapper and the bootstrap run for real against fake docker/git/curl
// binaries (docker/tests/fakes) in a temporary directory; see deploy-lib.mjs.
// Nothing here proves behaviour on a real host: see the open points in the
// package report for what needs a staging VPS.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { DOCKER_DIR, REPO_ROOT, dockerfileInstructions, read, render } from './lib.mjs';
import {
  DEPLOY_SCRIPT,
  NEW,
  OLD,
  OLDER,
  PROVISION_SCRIPT,
  SSH_SCRIPT,
  makeProvisionWorld,
  makeWorld,
  sha,
} from './deploy-lib.mjs';

const MODES = ['STAKING', 'SPOT', 'LISTING', 'MARGIN', 'ASYMMETRIC', 'GOVERNANCE', 'REWARDS', 'AFFILIATES', 'COPYTRADE', 'AGENTS', 'FAUCET'];
const WORKFLOW = join(REPO_ROOT, '.github', 'workflows', 'deploy.yml');
const workflowText = () => readFileSync(WORKFLOW, 'utf8');

const migration = (name, sql) => `-- LUNEX-MIGRATION ${name}\n${sql}\n`;
const deploy = (w, tag = NEW, env = {}) => w.run(['prod', tag], env);
// The commit the fake git resolves the known-good tag to (see fakes/git: pad).
const OLD_COMMIT = OLD.padEnd(40, '0');

// ───────────────────────────────────────────────────────────────────────────
describe('shell scripts parse', () => {
  for (const [label, file] of [
    ['lunex-deploy', DEPLOY_SCRIPT],
    ['lunex-deploy-ssh', SSH_SCRIPT],
    ['provision-vps.sh', PROVISION_SCRIPT],
  ]) {
    it(`bash -n ${label}`, () => {
      const r = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    });
  }
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy prod: order and health on a reachable address', () => {
  it('checks out the commit, pulls, backs up, migrates, starts, then probes health, in that order', () => {
    const w = makeWorld({ lastGood: OLD });
    const r = deploy(w);
    assert.equal(r.status, 0, r.err + r.out);
    const i = {
      fetch: w.idx('git -c safe.directory'),
      checkout: w.idx(/checkout --quiet --detach 3333333/),
      pull: w.idx(/ pull api listing-relayer frontend/),
      dump: w.idx('pg_dump'),
      migrate: w.idx('MIGRATE tag=3333333'),
      up: w.idx('UP tag=3333333 args=-d --no-deps api'),
      health: w.idx(/exec -T api wget .*\/health/),
    };
    for (const [k, v] of Object.entries(i)) assert.ok(v >= 0, `${k} missing from the call log`);
    assert.ok(i.checkout < i.pull, 'the commit is checked out before any file of it is used');
    assert.ok(i.pull < i.dump && i.dump < i.migrate && i.migrate < i.up && i.up < i.health, JSON.stringify(i));
  });

  it('probes the api inside the compose network and the published path with TLS, never a host port', () => {
    const w = makeWorld({ lastGood: OLD });
    deploy(w);
    assert.equal(w.count(/curl .*127\.0\.0\.1:4000/), 0, 'the api publishes no host port');
    assert.ok(w.count(/exec -T api wget .*127\.0\.0\.1:4000\/health/) >= 1);
    const published = w.log().filter((l) => l.startsWith('curl '));
    assert.ok(published.length >= 1, 'no published-path probe');
    for (const l of published) {
      assert.match(l, /--resolve lunex\.example\.org:443:127\.0\.0\.1 https:\/\/lunex\.example\.org\/health/);
      assert.doesNotMatch(l, / -k |--insecure/);
    }
  });

  it('every compose call uses the production env file', () => {
    const w = makeWorld({ lastGood: OLD });
    deploy(w);
    const compose = w.log().filter((l) => l.startsWith('docker compose '));
    assert.ok(compose.length > 5);
    for (const l of compose) assert.match(l, /--env-file \S+\/docker\/\.env\.prod/, l);
  });

  it('runs the one-off migration without a tty (no `docker compose run` without -T)', () => {
    const w = makeWorld({ lastGood: OLD });
    deploy(w);
    for (const l of w.log().filter((x) => / run /.test(x))) assert.match(l, / -T /, l);
  });

  it('records the new tag as known-good and keeps the previous one as the rollback target', () => {
    const w = makeWorld({ lastGood: OLD });
    deploy(w);
    assert.equal(w.state('prod.last_good'), NEW);
    assert.equal(w.state('prod.previous_good'), OLD);
  });

  it('takes the dump inside the database container and keeps it under the state directory', () => {
    const w = makeWorld({ lastGood: OLD });
    const r = deploy(w);
    assert.match(r.out, /backup: \S+\/state\/backups\/prod-\d{8}T\d{6}Z-pre-3333333\.dump/);
  });

  it('refuses a second deploy while another is running', () => {
    const w = makeWorld({ lastGood: OLD, files: { locked: '1' } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /another deploy or rollback is running/);
    assert.equal(w.count('UP tag='), 0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy prod: failure returns to the recorded known-good tag', () => {
  it('rolls back to the recorded tag, not to another local image, and reports loudly', () => {
    const w = makeWorld({
      lastGood: OLD,
      badTags: [NEW],
      files: { images_api: 'deadbee\ncafebab\n' },
    });
    const r = deploy(w);
    assert.notEqual(r.status, 0, 'a failed deploy must exit non-zero');
    assert.equal(w.fakeFile('api_tag'), OLD, 'the api must be back on the recorded tag');
    assert.ok(w.idx(`UP tag=${OLD}`) > w.idx(`UP tag=${NEW}`));
    assert.equal(w.count('UP tag=deadbee'), 0);
    assert.equal(w.count('UP tag=cafebab'), 0);
    assert.match(r.err, /DEPLOY OF 3333333 TO prod FAILED/);
    assert.match(r.err, /Rolled back to the known-good tag 1111111/);
    assert.match(r.err, /Pre-deploy dump: \S+pre-3333333\.dump/);
    assert.equal(w.state('prod.last_good'), OLD);
    assert.equal(w.state('prod.previous_good'), null);
  });

  it('puts the checkout back with the images', () => {
    const w = makeWorld({ lastGood: OLD, badTags: [NEW], head: OLD_COMMIT });
    deploy(w);
    assert.equal(w.fakeFile('head'), OLD_COMMIT);
  });

  it('adopts the healthy running release as known-good on the first run, and returns to it', () => {
    const w = makeWorld({ apiTag: OLD, running: ['api', 'postgres', 'nginx', 'listing-relayer', 'frontend'], badTags: [NEW] });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /adopted running release 1111111/);
    assert.equal(w.fakeFile('api_tag'), OLD);
    assert.equal(w.state('prod.last_good'), OLD);
  });

  it('says so, and invents nothing, when no known-good tag exists', () => {
    const w = makeWorld({ apiTag: '', running: ['postgres'], badTags: [NEW], files: { images_api: 'deadbee\n' } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /NO KNOWN-GOOD TAG IS RECORDED FOR prod/);
    const tags = w.log().filter((l) => l.startsWith('UP tag=')).map((l) => l.match(/tag=(\S*)/)[1]);
    assert.deepEqual([...new Set(tags)], [NEW]);
  });

  it('rolls back when the relayer of the new image never becomes healthy', () => {
    const w = makeWorld({ lastGood: OLD, files: { relayer_bad_tags: NEW } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.equal(w.fakeFile('api_tag'), OLD);
    assert.equal(w.state('prod.last_good'), OLD);
    assert.match(r.err, /Rolled back to the known-good tag 1111111/);
  });

  it('rolls back when the published path (nginx, TLS) does not answer ok', () => {
    const w = makeWorld({ lastGood: OLD, files: { pub_bad_tags: NEW } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.equal(w.fakeFile('api_tag'), OLD);
    assert.equal(w.state('prod.last_good'), OLD);
  });

  it('a failure before any image changed does not touch the running containers', () => {
    const w = makeWorld({ lastGood: OLD, files: { pull_fail: '1' } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.equal(w.count('UP tag='), 0);
    assert.match(r.err, /FAILED BEFORE ANY IMAGE WAS CHANGED/);
  });

  it('a failing backup stops the deploy before the migration', () => {
    const w = makeWorld({ lastGood: OLD, files: { backup_fail: '1' } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.equal(w.count('MIGRATE'), 0);
    assert.equal(w.count('UP tag='), 0);
  });

  it('a failing migration leaves the previous image running', () => {
    const w = makeWorld({ lastGood: OLD, files: { migrate_fail: '1' } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.equal(w.count('UP tag='), 0);
    assert.equal(w.fakeFile('api_tag'), OLD);
  });

  describe('the automatic rollback restores the whole release, not only the images', () => {
    const rolledBack = (opts = {}) => {
      const w = makeWorld({ lastGood: OLD, head: OLD_COMMIT, ...opts, files: { cfg_by_commit: '1', ...(opts.files ?? {}) } });
      const r = deploy(w);
      return { w, r };
    };
    const NGINX_RECREATE = /^docker compose .*--force-recreate --no-deps nginx/;

    it('puts the checkout back BEFORE the old images are started, so the compose files are those of the restored commit', () => {
      const { w, r } = rolledBack({ files: { pub_bad_tags: NEW } });
      assert.notEqual(r.status, 0);
      const restore = w.idx(new RegExp(`checkout --quiet --detach ${OLD_COMMIT}`));
      const upOld = w.idx(`UP tag=${OLD}`);
      assert.ok(restore >= 0, 'the checkout was not restored');
      assert.ok(restore < upOld, 'the old images were started before the checkout was restored');
      for (const l of w.log().filter((x) => x.startsWith(`UP tag=${OLD}`))) assert.ok(l.endsWith(`head=${OLD_COMMIT}`), l);
      for (const l of w.log().filter((x) => x.startsWith(`UP tag=${NEW}`))) assert.match(l, /head=3333333/);
    });

    it('re-applies the edge config of the restored commit when the failed release had recreated nginx, and probes the published path afterwards', () => {
      const { w, r } = rolledBack({ files: { pub_bad_tags: NEW } });
      assert.notEqual(r.status, 0);
      assert.equal(w.count(NGINX_RECREATE), 2, 'nginx must be recreated for the failed commit and again for the restored one');
      const upOld = w.idx(`UP tag=${OLD}`);
      const second = w.idx(NGINX_RECREATE, w.idx(NGINX_RECREATE) + 1);
      assert.ok(second > upOld, 'the edge is re-applied after the old images are back');
      assert.ok(w.idx(/^curl /, second) > second, 'the published path must be probed after the edge is restored');
      assert.match(r.err, /Rolled back to the known-good tag 1111111/);
      assert.match(r.err, /edge config/);
    });

    it('also brings the admin console back when the failed release had updated it', () => {
      const { w, r } = rolledBack({ running: ['api', 'postgres', 'nginx', 'listing-relayer', 'frontend', 'admin'], files: { pub_bad_tags: NEW } });
      assert.notEqual(r.status, 0);
      const adminUps = w.log().filter((l) => l.startsWith('UP tag=') && /args=-d --no-deps admin/.test(l));
      assert.deepEqual(adminUps.map((l) => l.match(/tag=(\S*)/)[1]), [NEW, OLD]);
    });

    it('does not touch the admin console when the failed release had not updated it', () => {
      const { w } = rolledBack({ files: { pub_bad_tags: NEW } });
      assert.equal(w.count(/args=-d --no-deps admin/), 0);
    });

    it('is not declared successful while the published path is still broken', () => {
      const { w, r } = rolledBack({ files: { pub_bad_tags: `${NEW} ${OLD}` } });
      assert.notEqual(r.status, 0);
      assert.match(r.err, /ROLLBACK DID NOT COMPLETE/);
      assert.doesNotMatch(r.err, /is serving it/);
      assert.ok(w.idx(/^curl /, w.idx(`UP tag=${OLD}`)) > 0, 'the published path was probed after the rollback');
    });

    it('is not declared successful when the checkout cannot be restored, and starts no old image on the failed files', () => {
      const { w, r } = rolledBack({ files: { pub_bad_tags: NEW, checkout_fail_for: OLD_COMMIT } });
      assert.notEqual(r.status, 0);
      assert.match(r.err, /ROLLBACK DID NOT COMPLETE/);
      assert.equal(w.count(`UP tag=${OLD}`), 0);
    });

    it('is not declared successful when the old api never becomes healthy again', () => {
      const { r } = rolledBack({ files: { bad_tags: `${NEW} ${OLD}` } });
      assert.notEqual(r.status, 0);
      assert.match(r.err, /ROLLBACK DID NOT COMPLETE/);
    });

    it('states in the banner what it did not change', () => {
      const { r } = rolledBack({ files: { pub_bad_tags: NEW } });
      assert.match(r.err, /last_good and previous_good are not changed/);
    });

    it('restores the files of the known-good release even when the shared checkout was left on another commit', () => {
      const { w, r } = rolledBack({ head: sha('b'), files: { pub_bad_tags: NEW } });
      assert.notEqual(r.status, 0);
      assert.equal(w.fakeFile('head'), OLD_COMMIT);
      assert.equal(w.count(new RegExp(`checkout --quiet --detach ${sha('b')}`)), 0, 'the stray commit must not be used as the restore target');
      for (const l of w.log().filter((x) => x.startsWith(`UP tag=${OLD}`))) assert.ok(l.endsWith(`head=${OLD_COMMIT}`), l);
    });

    it('falls back to the commit seen before the run only when the known-good tag has no commit', () => {
      const { w, r } = rolledBack({ head: sha('b'), files: { pub_bad_tags: NEW, unknown_tags: OLD } });
      assert.notEqual(r.status, 0);
      assert.equal(w.fakeFile('head'), sha('b'));
    });

    it('recreates the edge on the rollback path even when its recorded config hash is unchanged', () => {
      const w = makeWorld({ lastGood: OLD, head: OLD_COMMIT, files: { pub_bad_tags: NEW } });
      const r = deploy(w);
      assert.notEqual(r.status, 0);
      const upOld = w.idx(`UP tag=${OLD}`);
      assert.ok(w.idx(NGINX_RECREATE, upOld) > upOld, 'nginx must be force-recreated after the old images are back');
    });
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy: a step after the success record never rolls a serving release back', () => {
  it('marks the release done right after last_good is written and checks it before any rollback', () => {
    const s = readFileSync(DEPLOY_SCRIPT, 'utf8');
    const write = s.indexOf('state_write "$STACK.last_good" "$tag"');
    const done = s.indexOf('DEPLOY_DONE=1', write);
    assert.ok(write > 0 && done > write && done - write < 80, 'DEPLOY_DONE=1 must follow the last_good record directly');
    const onExit = s.slice(s.indexOf('on_exit() {'));
    assert.ok(onExit.indexOf('DEPLOY_DONE') > 0 && onExit.indexOf('DEPLOY_DONE') < onExit.indexOf('IMAGES_CHANGED'), 'on_exit must test DEPLOY_DONE before IMAGES_CHANGED');
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy prod: migration compatibility gate', () => {
  const applied = '20250101_init\n';
  const stops = (sql, label = sql) =>
    it(`stops before migrating: ${label}`, () => {
      const w = makeWorld({ lastGood: OLD, files: { applied, migrations_sql: migration('20250101_init', 'CREATE TABLE a (id int);') + migration('20260101_change', sql) } });
      const r = deploy(w);
      assert.notEqual(r.status, 0);
      assert.match(r.err, /DEPLOY STOPPED BEFORE MIGRATING/);
      assert.match(r.err, /20260101_change/);
      assert.equal(w.count('MIGRATE'), 0);
      assert.equal(w.count('pg_dump'), 0);
      assert.equal(w.count('UP tag='), 0);
      assert.equal(w.fakeFile('api_tag'), OLD);
      assert.equal(w.state('prod.last_good'), OLD);
    });
  const passes = (sql, label = sql) =>
    it(`allows an expand-only change: ${label}`, () => {
      const w = makeWorld({ lastGood: OLD, files: { applied, migrations_sql: migration('20250101_init', 'DROP TABLE old_applied;') + migration('20260101_change', sql) } });
      const r = deploy(w);
      assert.equal(r.status, 0, r.err);
      assert.equal(w.count('MIGRATE tag=3333333'), 1);
    });

  stops('ALTER TABLE "Trade" DROP COLUMN "legacy";', 'drop column');
  stops('DROP TABLE "Old";', 'drop table');
  stops('ALTER TABLE "Trade" RENAME COLUMN "a" TO "b";', 'rename column');
  stops('ALTER TABLE "Trade" ALTER COLUMN "qty" TYPE BIGINT;', 'column type change');
  stops('ALTER TABLE "Trade" ALTER COLUMN "qty" SET NOT NULL;', 'set not null');
  stops('ALTER TABLE "Trade" ADD COLUMN "fee" TEXT NOT NULL;', 'not null column without default');
  stops('DELETE FROM "Trade";', 'delete rows');
  stops('CREATE INDEX "i" ON "Trade"("a");\nALTER TABLE "Trade" DROP CONSTRAINT "c";', 'drop constraint after an index');

  passes('CREATE TABLE "New" (id int);');
  passes('ALTER TABLE "Trade" ADD COLUMN "note" TEXT;', 'nullable column');
  passes('ALTER TABLE "Trade" ADD COLUMN "fee" TEXT NOT NULL DEFAULT \'0\';', 'not null column with a default');
  passes('CREATE INDEX "i" ON "Trade"("a");', 'index');
  passes('-- DROP COLUMN mentioned only in a comment\nCREATE TABLE "X" (id int);', 'a comment is not a statement');

  it('lets root approve a named contracting migration', () => {
    const w = makeWorld({ lastGood: OLD, files: { applied, migrations_sql: migration('20260101_change', 'DROP TABLE "Old";') } });
    w.writeAllow('20260101_change\n');
    const r = deploy(w);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /approved in/);
  });

  it('does not let a different name approve it', () => {
    const w = makeWorld({ lastGood: OLD, files: { applied, migrations_sql: migration('20260101_change', 'DROP TABLE "Old";') } });
    w.writeAllow('20260101_other\n');
    assert.notEqual(deploy(w).status, 0);
  });

  it('ignores contracting statements in migrations that are already applied', () => {
    const w = makeWorld({ lastGood: OLD, files: { applied: '20260101_change\n', migrations_sql: migration('20260101_change', 'DROP TABLE "Old";') } });
    assert.equal(deploy(w).status, 0);
  });

  describe('fails closed: when the gate cannot see the migrations it stops before migrating', () => {
    const stopsClosed = (label, files) =>
      it(label, () => {
        const w = makeWorld({ lastGood: OLD, files });
        const r = deploy(w);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.err, /DEPLOY STOPPED BEFORE MIGRATING/);
        assert.doesNotMatch(r.out + r.err, /pending migrations are expand-only/);
        assert.doesNotMatch(r.out + r.err, /no migrations table yet/);
        assert.equal(w.count('MIGRATE'), 0);
        assert.equal(w.count('pg_dump'), 0);
        assert.equal(w.count('UP tag='), 0);
        assert.equal(w.fakeFile('api_tag'), OLD);
        assert.equal(w.state('prod.last_good'), OLD);
      });
    stopsClosed('the command that lists the new image migrations fails', { applied, dump_fail: '1', migrations_sql: migration('20260101_change', 'DROP TABLE "Old";') });
    stopsClosed('the command that lists the new image migrations prints nothing', { applied, migrations_sql: '' });
    stopsClosed('the migrations listing carries no migration marker', { applied, migrations_sql: 'DROP TABLE "Old";\n' });
    stopsClosed('the check for the migrations table fails', { has_fail: '1' });
    stopsClosed('the check for the migrations table answers something unexpected', { has_table: 'maybe' });
    stopsClosed('the list of applied migrations cannot be read', { applied_fail: '1', migrations_sql: migration('20260101_change', 'CREATE TABLE "New" (id int);') });
  });

  stops('ALTER TABLE "Trade" DROP "legacy";', 'drop column without the COLUMN keyword');
  stops('ALTER TABLE "Trade" ALTER COLUMN "qty" DROP DEFAULT;', 'drop default');
  passes('ALTER TABLE "Trade" ALTER COLUMN "qty" DROP NOT NULL;', 'drop not null (widens)');
  passes('DROP INDEX "i";', 'drop index');

  // The rules apply to each comma-separated clause of a statement, never to the
  // statement as a whole: a harmless clause must not excuse its neighbour.
  stops('ALTER TABLE "x" ALTER COLUMN "y" DROP NOT NULL, DROP COLUMN "z";', 'drop not null does not excuse a drop column in the same ALTER');
  stops('ALTER TABLE "x" DROP COLUMN "z", ALTER COLUMN "y" DROP NOT NULL;', 'drop column before a drop not null in the same ALTER');
  stops('ALTER TABLE "x" ADD COLUMN "a" TEXT NOT NULL, ADD COLUMN "b" INT NOT NULL DEFAULT 0;', 'a default on one added column does not excuse another');
  stops('ALTER TABLE "x" ADD COLUMN "a" TEXT NOT NULL, ALTER COLUMN "b" SET DEFAULT \'x\';', 'set default on another column does not excuse a not null column');
  stops('ALTER TABLE "x" ADD COLUMN "a" NUMERIC(57,18) NOT NULL;', 'a precision list is not a clause separator for a not null column');
  stops('ALTER TABLE "x" ADD COLUMN "a" NUMERIC(57,18) DEFAULT 0, DROP COLUMN "z";', 'a precision list does not hide a later drop column');
  passes('ALTER TABLE "x" ALTER COLUMN "y" DROP NOT NULL, DROP INDEX "i";', 'drop not null and drop index together');
  passes('ALTER TABLE "x" ADD COLUMN "a" TEXT NOT NULL DEFAULT \'\', ADD COLUMN "b" NUMERIC(57,18) NOT NULL DEFAULT 0, ADD COLUMN "c" TEXT;', 'every not null column carries its own default');
  passes('ALTER TABLE "x" ADD COLUMN "a" NUMERIC(57,18), ADD CONSTRAINT "ck" CHECK ("a" > 0 AND "a" < 10);', 'parentheses keep a clause whole');

  it('skips the gate on a database without a migrations table (nothing to stay compatible with)', () => {
    const w = makeWorld({ lastGood: OLD, files: { has_table: 'f', migrations_sql: migration('20250101_init', 'DROP TABLE "Old";') } });
    assert.equal(deploy(w).status, 0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy: the checkout follows the release', () => {
  it('refuses a production tag that is not reachable from origin/main, before touching anything', () => {
    const w = makeWorld({ lastGood: OLD, files: { not_on_main: NEW } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /not reachable from origin\/main/);
    assert.equal(w.count(/ pull /), 0);
    assert.equal(w.count('UP tag='), 0);
  });

  it('refuses a tag that matches no fetched commit', () => {
    const w = makeWorld({ lastGood: OLD, files: { unknown_tags: NEW } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /no commit matches image tag/);
  });

  it('runs git as the owner of the checkout, never as root', () => {
    const w = makeWorld({ lastGood: OLD });
    deploy(w);
    const gits = w.log().filter((l) => l.startsWith('runuser '));
    assert.ok(gits.length > 0);
    for (const l of gits) assert.match(l, /^runuser -u deploytest -- env HOME=\/home\/deploytest GIT_TERMINAL_PROMPT=0 git /);
  });

  it('a sandbox release may come from develop but is still refused when it is on neither branch', () => {
    const onDevelop = makeWorld({ files: { not_on_main: NEW, on_develop: NEW } });
    assert.equal(onDevelop.run(['sandbox', NEW]).status, 0);
    const neither = makeWorld({ files: { not_on_main: NEW } });
    const r = neither.run(['sandbox', NEW]);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /not reachable from origin\/main or origin\/develop/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy: files mounted from the checkout reach the running services', () => {
  it('recreates nginx when its config changed since the last apply, and only then', () => {
    const w = makeWorld({ lastGood: OLD });
    assert.equal(deploy(w).status, 0);
    assert.equal(w.count(/^docker compose .*--force-recreate --no-deps nginx/), 1, 'first run applies the config once');
    assert.ok(w.state('cfg-nginx'));
    w.set('log', '');
    assert.equal(deploy(w, NEW).status, 0);
    assert.equal(w.count(/^docker compose .*--force-recreate --no-deps nginx/), 0, 'unchanged config is not recreated');
    assert.ok(w.count(/exec -T nginx nginx -s reload/) >= 1, 'certificates renewed in place are picked up by a reload');
  });

  it('recreates it again when the new commit changes the file', () => {
    const w = makeWorld({ lastGood: OLD, files: { cfg_by_commit: '1' } });
    assert.equal(deploy(w, NEW).status, 0);
    w.set('log', '');
    assert.equal(deploy(w, '4444444').status, 0);
    assert.equal(w.count(/^docker compose .*--force-recreate --no-deps nginx/), 1);
  });

  it('validates a changed nginx template before touching the running stack', () => {
    const w = makeWorld({ lastGood: OLD, files: { nginx_validate_fail: '1' } });
    const r = deploy(w);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /does not validate/);
    assert.equal(w.count(/ pull /), 0);
    assert.equal(w.count('UP tag='), 0);
  });

  it('recreates nginx with the sandbox overlay when the sandbox is provisioned', () => {
    const w = makeWorld({ lastGood: OLD, sandboxEnv: true });
    assert.equal(deploy(w).status, 0);
    const nginxCalls = w.log().filter((l) => /^docker compose .*(--force-recreate --no-deps nginx|exec -T nginx)/.test(l));
    assert.ok(nginxCalls.length > 0);
    for (const l of nginxCalls) assert.match(l, /docker-compose\.sandbox\.yml/);
    const plain = makeWorld({ lastGood: OLD });
    deploy(plain);
    for (const l of plain.log().filter((x) => /exec -T nginx/.test(x))) assert.doesNotMatch(l, /docker-compose\.sandbox\.yml/);
  });

  it('updates the admin console only when it is running and an image for the tag exists', () => {
    const off = makeWorld({ lastGood: OLD });
    deploy(off);
    assert.equal(off.count(/ pull admin/), 0);
    assert.equal(off.count(/^docker compose .*--no-deps admin/), 0);

    const on = makeWorld({ lastGood: OLD, running: ['api', 'postgres', 'nginx', 'listing-relayer', 'frontend', 'admin'] });
    assert.equal(deploy(on).status, 0);
    assert.equal(on.count(/ pull admin/), 1);
    assert.equal(on.count(/^docker compose .*--no-deps admin/), 1);

    const noImage = makeWorld({ lastGood: OLD, running: ['api', 'postgres', 'nginx', 'listing-relayer', 'frontend', 'admin'], files: { admin_pull_fail: '1' } });
    const r = deploy(noImage);
    assert.equal(r.status, 0);
    assert.match(r.err, /NOT updated/);
    assert.equal(noImage.count(/^docker compose .*--no-deps admin/), 0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy rollback', () => {
  it('returns to the recorded previous tag and nothing else, and is not redeployed by itself', () => {
    const w = makeWorld({ lastGood: NEW, previousGood: OLD });
    const r = w.run(['rollback']);
    assert.equal(r.status, 0, r.err + r.out);
    assert.equal(w.fakeFile('api_tag'), OLD);
    assert.equal(w.count(`UP tag=${NEW}`), 0);
    assert.equal(w.count(/ pull /), 0, 'a rollback pulls nothing');
    assert.equal(w.count('MIGRATE'), 0, 'a rollback never migrates');
    assert.ok(w.idx(/checkout --quiet --detach 1111111/) >= 0, 'the checkout follows the images');
    assert.equal(w.state('prod.last_good'), OLD);
    assert.equal(w.state('prod.previous_good'), null, 'the release that was left is not a rollback target');
  });

  it('refuses when no previous known-good tag is recorded', () => {
    const w = makeWorld({ lastGood: NEW });
    const r = w.run(['rollback']);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /no previous known-good tag is recorded/);
    assert.equal(w.count('UP tag='), 0);
  });

  it('fails loudly and keeps the records when the rolled-back release is not healthy', () => {
    const w = makeWorld({ lastGood: NEW, previousGood: OLD, badTags: [OLD] });
    const r = w.run(['rollback']);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /ROLLBACK OF PRODUCTION FAILED/);
    assert.equal(w.state('prod.last_good'), NEW);
    assert.equal(w.state('prod.previous_good'), OLD);
  });

  it('status prints the records without taking the lock or touching docker', () => {
    const w = makeWorld({ lastGood: NEW, previousGood: OLDER, files: { locked: '1' } });
    const r = w.run(['status']);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /prod: last_good=3333333 previous_good=2222222/);
    assert.equal(w.count('docker '), 0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy sandbox', () => {
  it('uses the sandbox services and the in-network health probe on its own port', () => {
    const w = makeWorld({ sandboxEnv: true, files: { not_on_main: NEW, on_develop: NEW } });
    const r = w.run(['sandbox', NEW]);
    assert.equal(r.status, 0, r.err + r.out);
    assert.ok(w.count(/exec -T sandbox-api wget .*127\.0\.0\.1:4010\/health/) >= 1);
    assert.equal(w.count(/127\.0\.0\.1:4000/), 0);
    assert.ok(w.idx('pg_dump') < w.idx('MIGRATE'));
    assert.match(r.out, /backup: \S+\/backups\/sandbox-\d{8}T\d{6}Z-pre-3333333\.dump/);
    assert.equal(w.state('sandbox.last_good'), NEW);
    assert.ok(w.count(/--resolve sandbox\.example\.org:443:127\.0\.0\.1/) >= 1);
    for (const l of w.log().filter((x) => x.startsWith('docker compose '))) assert.match(l, /--profile sandbox/);
  });

  it('leaves the shared checkout on the production known-good commit, on success and on failure', () => {
    const ok = makeWorld({ lastGood: OLD, sandboxEnv: true, files: { not_on_main: NEW, on_develop: NEW } });
    assert.equal(ok.run(['sandbox', NEW]).status, 0);
    assert.equal(ok.fakeFile('head'), OLD.padEnd(40, '0'));
    const bad = makeWorld({ lastGood: OLD, sandboxEnv: true, badTags: [NEW], files: { not_on_main: NEW, on_develop: NEW } });
    writeFileSync(join(bad.dir, 'state', 'sandbox.last_good'), `${OLD}\n`);
    assert.notEqual(bad.run(['sandbox', NEW]).status, 0);
    assert.equal(bad.fakeFile('head'), OLD.padEnd(40, '0'));
  });

  it('rolls the sandbox back to its own recorded tag on a failed health check', () => {
    const w = makeWorld({ files: { not_on_main: NEW, on_develop: NEW }, badTags: [NEW] });
    writeFileSync(join(w.dir, 'state', 'sandbox.last_good'), `${OLD}\n`);
    const r = w.run(['sandbox', NEW]);
    assert.notEqual(r.status, 0);
    assert.equal(w.fakeFile('api_tag'), OLD);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy argument handling', () => {
  it('rejects tags that are not a git sha, and unknown commands', () => {
    const w = makeWorld({ lastGood: OLD });
    for (const args of [['prod', 'latest'], ['prod', 'abc'], ['prod', '../x'], ['prod'], ['prod', NEW, 'x'], ['rollback', 'x'], ['status', 'x'], ['frob'], []]) {
      const r = w.run(args);
      assert.notEqual(r.status, 0, JSON.stringify(args));
    }
    assert.equal(w.count('UP tag='), 0);
  });

  it('provisioning creates the root-owned approval list the migration gate reads, and never overwrites it', () => {
    const prov = readFileSync(PROVISION_SCRIPT, 'utf8');
    const gate = readFileSync(DEPLOY_SCRIPT, 'utf8');
    const file = gate.match(/^CONTRACT_ALLOW_FILE=(\S+)/m)[1];
    assert.ok(prov.includes(file), `provision-vps.sh does not create ${file}`);
    assert.match(prov, new RegExp(`if \\[\\[ ! -f ${file.replace(/[.\/]/g, '\\$&')} \\]\\]`), 'must not overwrite an existing list');
    assert.match(prov, new RegExp(`install -o root -g root -m 0644 /dev/null ${file.replace(/[.\/]/g, '\\$&')}`));
  });

  it('documents the order, the rollback rule and the migration rule in its header', () => {
    const head = readFileSync(DEPLOY_SCRIPT, 'utf8').split('\nset -euo pipefail')[0];
    for (const needle of ['MIGRATION RULE', 'expand', 'contract', 'known-good', 'backup', 'migrate', 'check out']) {
      assert.ok(head.includes(needle) || head.toLowerCase().includes(needle.toLowerCase()), `header does not mention "${needle}"`);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('lunex-deploy-ssh forced command', () => {
  const run = (cmd) => {
    const w = makeWorld();
    const r = spawnSync('bash', [SSH_SCRIPT], { encoding: 'utf8', env: { PATH: `${w.bin}:/usr/bin:/bin`, SSH_ORIGINAL_COMMAND: cmd, FAKE: w.fake } });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  for (const [cmd, expected] of [
    ['prod abc1234', 'SUDO -n /usr/local/bin/lunex-deploy prod abc1234'],
    ['lunex-deploy sandbox abc1234', 'SUDO -n /usr/local/bin/lunex-deploy sandbox abc1234'],
    ['rollback', 'SUDO -n /usr/local/bin/lunex-deploy rollback'],
    ['lunex-deploy status', 'SUDO -n /usr/local/bin/lunex-deploy status'],
  ]) {
    it(`accepts "${cmd}"`, () => {
      const r = run(cmd);
      assert.equal(r.status, 0, r.err);
      assert.equal(r.out.trim(), expected);
    });
  }
  for (const cmd of ['', 'prod', 'prod a b', 'rollback now', 'status now', 'sandbox', 'bash', 'prod abc1234; id', 'PROD abc1234', 'lunex-deploy', 'lunex-deploy lunex-deploy prod abc1234', 'prod abc1234\nid']) {
    it(`rejects ${JSON.stringify(cmd)}`, () => {
      const r = run(cmd);
      assert.equal(r.status, 2);
      assert.match(r.err, /rejected command/);
      assert.equal(r.out, '');
    });
  }
});

// ───────────────────────────────────────────────────────────────────────────
describe('TLS: issuance, one lineage per host, renewal and reload', () => {
  const nginxLineages = () => [...new Set([...read('nginx.prod.conf').matchAll(/\/etc\/letsencrypt\/live\/([a-z0-9.-]+)\//g)].map((m) => m[1]))].sort();
  const compose = () => render(['docker-compose.prod.yml']).model;

  it('the bootstrap issues exactly the certificate lineages nginx.prod.conf reads', () => {
    const w = makeProvisionWorld();
    const r = w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    assert.equal(r.status, 0, r.out);
    const names = w.log().filter((l) => l.includes('certbot certonly')).map((l) => l.match(/--cert-name (\S+)/)[1]).sort();
    assert.deepEqual(names, nginxLineages());
    assert.deepEqual(names, ['lunex-sandbox.lunes.io', 'lunex.lunes.io', 'sandbox.lunes.io']);
  });

  it('each issuance uses the webroot authenticator that `certbot renew` replays, through the certbot binary', () => {
    const w = makeProvisionWorld();
    w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    const issues = w.log().filter((l) => l.includes('certbot certonly'));
    assert.equal(issues.length, 3);
    for (const l of issues) {
      assert.match(l, /--entrypoint certbot certbot certonly/, 'the service entrypoint (renew loop) must be overridden');
      assert.match(l, /--webroot -w \/var\/lib\/letsencrypt/);
      assert.doesNotMatch(l, /--standalone/);
      assert.match(l, /--non-interactive/);
    }
  });

  it('starts a throw-away http-only nginx first and removes it afterwards; never starts the stack', () => {
    const w = makeProvisionWorld();
    w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    const log = w.log();
    const start = log.findIndex((l) => l.includes('--name lunex-acme-bootstrap'));
    const firstIssue = log.findIndex((l) => l.includes('certbot certonly'));
    const lastRm = log.map((l, i) => (l.startsWith('docker rm -f lunex-acme-bootstrap') ? i : -1)).filter((i) => i >= 0).pop();
    assert.ok(start >= 0 && start < firstIssue && firstIssue < lastRm);
    assert.match(log[start], /-p 80:80/);
    assert.match(log[start], /--entrypoint nginx nginx/);
    assert.equal(log.filter((l) => / up /.test(l)).length, 0, 'the bootstrap must not start the stack (nginx needs the certificates first)');
  });

  it('every compose call passes the production env file', () => {
    const w = makeProvisionWorld();
    w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    const calls = w.log().filter((l) => l.startsWith('docker compose '));
    assert.ok(calls.length >= 5);
    for (const l of calls) assert.match(l, /--env-file \S+\/docker\/\.env\.prod/);
  });

  it('is idempotent: nothing is requested when every lineage exists', () => {
    const w = makeProvisionWorld({ files: { certs_present: 'lunex.lunes.io lunex-sandbox.lunes.io sandbox.lunes.io' } });
    const r = w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    assert.equal(r.status, 0, r.out);
    assert.equal(w.log().filter((l) => l.includes('certonly') || l.includes('lunex-acme-bootstrap')).length, 0);
  });

  it('requests only the missing lineages', () => {
    const w = makeProvisionWorld({ files: { certs_present: 'lunex.lunes.io' } });
    w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    const names = w.log().filter((l) => l.includes('certbot certonly')).map((l) => l.match(/--cert-name (\S+)/)[1]).sort();
    assert.deepEqual(names, ['lunex-sandbox.lunes.io', 'sandbox.lunes.io']);
  });

  it('fails closed, and still removes the temporary server, when issuance fails', () => {
    const w = makeProvisionWorld({ files: { certbot_fail: '1' } });
    const r = w.run(['--tls-bootstrap'], { ACME_EMAIL: 'ops@example.org' });
    assert.notEqual(r.status, 0);
    assert.ok(w.log().some((l) => l.startsWith('docker rm -f lunex-acme-bootstrap')));
  });

  it('needs a contact address', () => {
    const w = makeProvisionWorld();
    const r = w.run(['--tls-bootstrap'], {});
    assert.notEqual(r.status, 0);
    assert.match(r.out, /ACME_EMAIL/);
    assert.equal(w.log().length, 0);
  });

  it('the bootstrap runs as the deploy user (root is not required for this mode)', () => {
    const text = readFileSync(PROVISION_SCRIPT, 'utf8');
    assert.match(text, /"\$\{1:-\}" != "--tls-bootstrap" && "\$EUID" -ne 0/);
  });

  it('the documented procedure no longer starts nginx before certificates exist', () => {
    const text = readFileSync(PROVISION_SCRIPT, 'utf8');
    assert.doesNotMatch(text, /up -d nginx/);
    assert.doesNotMatch(text, /HTTP only, no SSL block yet/);
    assert.match(text, /--tls-bootstrap/);
  });

  it('certbot and nginx share the account/certificate store and the ACME webroot', () => {
    const { certbot, nginx } = compose().services;
    const mounts = (s) => Object.fromEntries((s.volumes ?? []).map((v) => [v.target, v.source]));
    assert.equal(mounts(certbot)['/etc/letsencrypt'], mounts(nginx)['/etc/letsencrypt']);
    assert.equal(mounts(certbot)['/var/lib/letsencrypt'], mounts(nginx)['/var/lib/letsencrypt']);
  });

  it('certbot restarts with the host and renews on a loop', () => {
    const { certbot } = compose().services;
    assert.equal(certbot.restart, 'unless-stopped');
    assert.match(JSON.stringify(certbot.entrypoint), /certbot renew/);
    assert.match(JSON.stringify(certbot.entrypoint), /while :/);
  });

  it('nginx reloads on a schedule shorter than the renewal check, so a renewed certificate is served', () => {
    const { nginx } = compose().services;
    const cmd = JSON.stringify(nginx.command);
    const reload = cmd.match(/sleep (\d+)h; nginx -s reload/);
    assert.ok(reload, `nginx command has no reload loop: ${cmd}`);
    const renew = JSON.stringify(compose().services.certbot.entrypoint).match(/sleep (\d+)h/);
    assert.ok(Number(reload[1]) <= Number(renew[1]) , 'reload period must not exceed the renewal check period');
  });

  it('the deploy wrapper reloads nginx on every prod deploy and probes the public host over TLS', () => {
    const w = makeWorld({ lastGood: OLD });
    deploy(w);
    assert.ok(w.idx(/exec -T nginx nginx -s reload/) >= 0);
  });

  it('the wrapper config written by provisioning names the hosts the wrapper probes', () => {
    const text = readFileSync(PROVISION_SCRIPT, 'utf8');
    assert.match(text, /PUBLIC_HOST=\$\{DOMAIN\}/);
    assert.match(text, /SANDBOX_HOST=\$\{DOMAIN_SANDBOX\}/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('frontend image build contract', () => {
  const instrs = () => dockerfileInstructions(read('Dockerfile.frontend'));
  const strictRun = () => {
    const ins = instrs().find((i) => i.startsWith('RUN') && i.includes('frontend build check: passed'));
    assert.ok(ins, 'no strict build-check RUN instruction');
    return ins.replace(/^RUN\s+/, '');
  };
  const buildRun = () => {
    const ins = instrs().find((i) => i.startsWith('RUN') && i.includes('npm run build:prod'));
    assert.ok(ins, 'no build RUN instruction');
    return ins.replace(/^RUN\s+/, '');
  };
  const ADDR = (c) => `5${c}`.repeat(1).padEnd(47, c);
  const goodEnv = () => ({
    LUNEX_FRONTEND_STRICT_BUILD: 'true',
    REACT_APP_NETWORK: 'mainnet',
    REACT_APP_SPOT_API_URL: 'https://lunex.lunes.io',
    REACT_APP_GENESIS_HASH: `0x${'a'.repeat(64)}`,
    REACT_APP_LUNES_GENESIS_HASH: `0x${'a'.repeat(64)}`,
    REACT_APP_SIGNING_DOMAIN: 'lunex.lunes.io',
    REACT_APP_FACTORY_CONTRACT: ADDR('A'),
    REACT_APP_ROUTER_CONTRACT: ADDR('B'),
    REACT_APP_WNATIVE_CONTRACT: ADDR('C'),
    REACT_APP_SPOT_SETTLEMENT_CONTRACT: ADDR('D'),
    REACT_APP_STAKING_CONTRACT: ADDR('E'),
    REACT_APP_REWARDS_CONTRACT: ADDR('F'),
    REACT_APP_LISTING_MANAGER_CONTRACT: ADDR('G'),
    REACT_APP_COPY_VAULT_CONTRACT: ADDR('H'),
    REACT_APP_FAUCET_URL: '',
    ...Object.fromEntries(MODES.map((m) => [`REACT_APP_ENABLE_${m}`, 'true'])),
    REACT_APP_ENABLE_FAUCET: 'false',
  });
  const check = (env) => spawnSync('sh', ['-c', strictRun()], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  const fails = (label, mutate, pattern) =>
    it(`strict build fails: ${label}`, () => {
      const env = goodEnv();
      mutate(env);
      const r = check(env);
      assert.notEqual(r.status, 0, 'build check passed but must fail');
      assert.match(r.stderr, pattern);
    });

  it('declares every mode flag of the contract as a build arg without a default, and passes it to the build', () => {
    const args = instrs().filter((i) => i.startsWith('ARG REACT_APP_ENABLE_'));
    assert.deepEqual(args.map((a) => a.match(/^ARG REACT_APP_ENABLE_([A-Z]+)/)[1]).sort(), [...MODES].sort());
    for (const a of args) assert.match(a, /^ARG REACT_APP_ENABLE_[A-Z]+=""$/, `${a}: a default would hide a missing value`);
    const env = instrs().find((i) => i.startsWith('ENV REACT_APP_NETWORK'));
    for (const m of MODES) assert.ok(env.includes(`REACT_APP_ENABLE_${m}=$REACT_APP_ENABLE_${m}`), `${m} not exported to the build`);
  });

  it('checks the build inputs before compiling (before COPY of the sources and the build)', () => {
    const list = instrs();
    const check = list.findIndex((i) => i.includes('frontend build check: passed'));
    const copySrc = list.findIndex((i) => i === 'COPY . .');
    const build = list.findIndex((i) => i.includes('npm run build:prod'));
    assert.ok(check > 0 && check < copySrc && copySrc < build);
  });

  it('strict build passes with a complete, valid set', () => {
    const r = check(goodEnv());
    assert.equal(r.status, 0, r.stderr);
  });

  for (const m of MODES) fails(`${m} flag missing`, (e) => { e[`REACT_APP_ENABLE_${m}`] = ''; }, new RegExp(`REACT_APP_ENABLE_${m} must be exactly true or false`));
  fails('a flag that is not true/false', (e) => { e.REACT_APP_ENABLE_SPOT = 'yes'; }, /REACT_APP_ENABLE_SPOT must be exactly/);
  fails('API url missing', (e) => { e.REACT_APP_SPOT_API_URL = ''; }, /REACT_APP_SPOT_API_URL is required/);
  fails('API url over http', (e) => { e.REACT_APP_SPOT_API_URL = 'http://lunex.lunes.io'; }, /must be an https URL/);
  for (const host of ['localhost', 'api.localhost', '127.0.0.1', '10.0.0.5', '192.168.1.2', '172.20.0.1', '169.254.1.1', '0.0.0.0']) {
    fails(`API url on a private host (${host})`, (e) => { e.REACT_APP_SPOT_API_URL = `https://${host}:4000/x`; }, /local or private host/);
  }
  fails('genesis hash malformed', (e) => { e.REACT_APP_GENESIS_HASH = '0x1234'; }, /REACT_APP_GENESIS_HASH must be 0x/);
  fails('genesis hashes disagree', (e) => { e.REACT_APP_LUNES_GENESIS_HASH = `0x${'b'.repeat(64)}`; }, /differ/);
  fails('network unknown', (e) => { e.REACT_APP_NETWORK = 'devnet'; }, /mainnet or testnet/);
  fails('signing domain missing', (e) => { e.REACT_APP_SIGNING_DOMAIN = ''; }, /REACT_APP_SIGNING_DOMAIN is required/);
  for (const c of ['FACTORY', 'ROUTER', 'WNATIVE']) {
    fails(`${c} contract missing (swap and pools are always on)`, (e) => { e[`REACT_APP_${c}_CONTRACT`] = ''; }, new RegExp(`REACT_APP_${c}_CONTRACT is required`));
  }
  fails('address malformed', (e) => { e.REACT_APP_ROUTER_CONTRACT = 'not-an-address'; }, /REACT_APP_ROUTER_CONTRACT is not a valid address/);
  for (const [mode, contract] of [['SPOT', 'SPOT_SETTLEMENT'], ['STAKING', 'STAKING'], ['REWARDS', 'REWARDS'], ['LISTING', 'LISTING_MANAGER'], ['COPYTRADE', 'COPY_VAULT']]) {
    fails(`${contract} contract missing while ${mode} is on`, (e) => { e[`REACT_APP_${contract}_CONTRACT`] = ''; }, new RegExp(`REACT_APP_${contract}_CONTRACT is required`));
    it(`strict build does not need the ${contract} contract once ${mode} is switched off`, () => {
      const e = goodEnv();
      e[`REACT_APP_ENABLE_${mode}`] = 'false';
      e[`REACT_APP_${contract}_CONTRACT`] = '';
      assert.equal(check(e).status, 0);
    });
  }
  fails('faucet on without a faucet url', (e) => { e.REACT_APP_ENABLE_FAUCET = 'true'; }, /REACT_APP_FAUCET_URL is required/);

  it('a non-strict build performs no checks', () => {
    const r = check({ LUNEX_FRONTEND_STRICT_BUILD: 'false', REACT_APP_NETWORK: 'nonsense' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('an empty mode flag is not exported to the bundle (unset means on); an explicit value is', () => {
    const script = buildRun().replace(/npm run build:prod/, 'printenv').replace(/npm run build(?!:)/, 'printenv');
    const r = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, LUNEX_FRONTEND_STRICT_BUILD: 'false', ...Object.fromEntries(MODES.map((m) => [`REACT_APP_ENABLE_${m}`, ''])), REACT_APP_ENABLE_STAKING: 'false' },
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.ok(lines.includes('REACT_APP_ENABLE_STAKING=false'));
    assert.equal(lines.filter((l) => /^REACT_APP_ENABLE_(?!STAKING)/.test(l)).length, 0);
  });

  const FILES = {
    'docker-compose.prod.yml': { file: ['docker-compose.prod.yml'], svc: 'frontend', prefix: '' },
    'docker-compose.doppler.yml': { file: ['docker-compose.doppler.yml'], svc: 'frontend', prefix: '' },
    'docker-compose.testnet.yml': { file: ['docker-compose.testnet.yml'], svc: 'frontend', prefix: 'TESTNET_' },
    'docker-compose.sandbox.yml': { file: ['docker-compose.prod.yml', 'docker-compose.sandbox.yml'], svc: 'sandbox-frontend', prefix: 'SANDBOX_' },
  };
  for (const [name, { file, svc, prefix }] of Object.entries(FILES)) {
    it(`${name}: every mode flag is an explicit build arg, on by default, switched off by ${prefix}ENABLE_<MODE>=false`, () => {
      const on = render(file);
      assert.ok(on.ok, on.stderr);
      const args = on.model.services[svc].build.args;
      for (const m of MODES) assert.equal(args[`REACT_APP_ENABLE_${m}`], 'true', `${m} default`);
      // each build arg reads its own variable (text check), and one render with
      // every variable off proves the values reach the build
      const text = read(file.length > 1 ? file[file.length - 1] : file[0]);
      for (const m of MODES) {
        assert.ok(text.includes(`REACT_APP_ENABLE_${m}: \${${prefix}ENABLE_${m}:-true}`), `${name}: ${m} is not wired to ${prefix}ENABLE_${m}`);
      }
      const off = render(file, { env: Object.fromEntries(MODES.map((m) => [`${prefix}ENABLE_${m}`, 'false'])) });
      for (const m of MODES) assert.equal(off.model.services[svc].build.args[`REACT_APP_ENABLE_${m}`], 'false', `${prefix}ENABLE_${m}`);
    });
  }
});

// ───────────────────────────────────────────────────────────────────────────
describe('deploy workflow', () => {
  const jobs = () => {
    const body = workflowText().split(/^jobs:\n/m)[1];
    const out = {};
    let cur = null;
    for (const line of body.split('\n')) {
      const h = line.match(/^  ([a-z0-9-]+):\s*$/);
      if (h) { cur = h[1]; out[cur] = []; } else if (cur) out[cur].push(line);
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n')]));
  };
  const needsOf = (block) => {
    const m = block.match(/^    needs:\s*(\[[^\]]*\]|\S+)/m);
    if (!m) return [];
    return m[1].replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  };
  const ifOf = (block) => (block.match(/^    if:\s*(.+)$/m) ?? [])[1] ?? '';
  /** the shell script of the first step of `job` whose name matches */
  const scriptOf = (block, stepName) => {
    const start = block.indexOf(`- name: ${stepName}`);
    assert.ok(start >= 0, `step "${stepName}" not found`);
    const rest = block.slice(start).split('\n');
    const at = rest.findIndex((l) => /^\s+run: \|\s*$/.test(l));
    assert.ok(at >= 0);
    const indent = rest[at + 1].match(/^ */)[0].length;
    const lines = [];
    for (const l of rest.slice(at + 1)) {
      if (l.trim() !== '' && l.match(/^ */)[0].length < indent) break;
      lines.push(l.slice(indent));
    }
    return lines.join('\n');
  };

  it('has no way to skip tests or scans', () => {
    const t = workflowText();
    assert.doesNotMatch(t, /skip_tests/);
    assert.doesNotMatch(t, /inputs\.skip/);
  });

  it('only the chat notification may continue on error', () => {
    const t = workflowText();
    const hits = [...t.matchAll(/continue-on-error:\s*true/g)];
    assert.equal(hits.length, 1);
    assert.ok(t.slice(0, hits[0].index).split('\n').slice(-12).join('\n').includes('Notify deployment') || t.slice(hits[0].index - 600, hits[0].index).includes('slack'));
  });

  it('uses npm ci and one Node major that matches the images', () => {
    const t = workflowText();
    assert.doesNotMatch(t, /npm install/);
    assert.match(t, /NODE_VERSION: '20'/);
    assert.match(read('Dockerfile.api'), /FROM node:20\./);
  });

  it('the target is resolved once: production needs main, a dev dispatch can never reach production, rollback runs alone', () => {
    const plan = scriptOf(jobs().plan, 'Resolve the target');
    const run = (env) => {
      const out = join(mkdtempSync(join(tmpdir(), 'lunex-plan-')), 'out');
      writeFileSync(out, '');
      const r = spawnSync('bash', ['-c', plan], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, INPUT_ENVIRONMENT: '', ...env } });
      const target = (readFileSync(out, 'utf8').match(/^target=(.*)$/m) ?? [])[1];
      return { status: r.status, target };
    };
    assert.deepEqual(run({ EVENT: 'push', REF: 'refs/heads/main' }), { status: 0, target: 'prod' });
    assert.deepEqual(run({ EVENT: 'push', REF: 'refs/heads/develop' }), { status: 0, target: 'sandbox' });
    assert.deepEqual(run({ EVENT: 'pull_request', REF: 'refs/pull/1/merge' }), { status: 0, target: 'none' });
    assert.deepEqual(run({ EVENT: 'workflow_dispatch', REF: 'refs/heads/main', INPUT_ENVIRONMENT: 'dev' }), { status: 0, target: 'sandbox' });
    assert.deepEqual(run({ EVENT: 'workflow_dispatch', REF: 'refs/heads/main', INPUT_ENVIRONMENT: 'prod' }), { status: 0, target: 'prod' });
    assert.deepEqual(run({ EVENT: 'workflow_dispatch', REF: 'refs/heads/main', INPUT_ENVIRONMENT: 'rollback' }), { status: 0, target: 'rollback' });
    assert.notEqual(run({ EVENT: 'workflow_dispatch', REF: 'refs/heads/develop', INPUT_ENVIRONMENT: 'prod' }).status, 0);
    assert.notEqual(run({ EVENT: 'workflow_dispatch', REF: 'refs/heads/develop', INPUT_ENVIRONMENT: 'rollback' }).status, 0);
    assert.notEqual(run({ EVENT: 'workflow_dispatch', REF: 'refs/heads/feature', INPUT_ENVIRONMENT: 'dev' }).status, 0);
  });

  it('each deploy job is gated by the resolved target, not by the branch alone', () => {
    const j = jobs();
    assert.match(ifOf(j['deploy-prod']), /target == 'prod'/);
    assert.match(ifOf(j['deploy-sandbox']), /target == 'sandbox'/);
    assert.match(ifOf(j.rollback), /target == 'rollback'/);
    assert.doesNotMatch(j['deploy-prod'], /github\.ref == 'refs\/heads\/main'/);
  });

  it('a rollback run skips every gate, build and deploy job (nothing can redeploy the bad release)', () => {
    const j = jobs();
    for (const name of ['security', 'lint', 'test-api', 'test-frontend', 'infra-harness']) assert.match(ifOf(j[name]), /target != 'rollback'/, name);
    for (const name of ['build', 'scan-images', 'ci-gate', 'deploy-prod', 'deploy-sandbox']) {
      assert.match(ifOf(j[name]), /target == '(prod|sandbox)'/, name);
    }
    assert.deepEqual(needsOf(j.rollback), ['plan']);
  });

  it('the build waits for every gate: audit, typecheck, API tests, frontend tests, harness and the CI workflow', () => {
    const needs = needsOf(jobs().build);
    for (const g of ['security', 'lint', 'test-api', 'test-frontend', 'infra-harness', 'ci-gate']) assert.ok(needs.includes(g), `build does not wait for ${g}`);
  });

  it('deploys wait for the build and the blocking scan', () => {
    const j = jobs();
    for (const name of ['deploy-prod', 'deploy-sandbox']) {
      const n = needsOf(j[name]);
      assert.ok(n.includes('build') && n.includes('scan-images'), name);
    }
  });

  it('runs the infra harness without a daemon', () => {
    assert.match(jobs()['infra-harness'], /node --test docker\/tests\/\*\.test\.mjs/);
  });

  it('the vulnerability scan blocks on fixable HIGH and CRITICAL findings', () => {
    const scan = jobs()['scan-images'];
    const blocking = scan.split('- name:').filter((s) => /exit-code: '1'/.test(s));
    assert.equal(blocking.length, 1);
    assert.match(blocking[0], /severity: 'CRITICAL,HIGH'/);
    assert.match(blocking[0], /ignore-unfixed: true/);
    assert.doesNotMatch(scan, /continue-on-error/);
    assert.match(scan, /if: \$\{\{ always\(\) \}\}\n\s+uses: github\/codeql-action\/upload-sarif/, 'the report is uploaded even when the scan blocks');
  });

  it('the scan matrix follows what was built (sandbox bundle on develop, production bundle on main)', () => {
    assert.match(jobs()['scan-images'], /image: \$\{\{ fromJSON\(needs\.build\.outputs\.scan_images\) \}\}/);
    assert.match(jobs().build, /fe=frontend-sandbox/);
  });

  for (const name of ['deploy-prod', 'deploy-sandbox', 'rollback']) {
    it(`${name}: the post-deploy check reads the JSON body, follows no redirect and tests more than /health`, () => {
      const block = jobs()[name];
      assert.doesNotMatch(block, /curl -sf/);
      assert.match(block, /--max-redirs 0/);
      assert.match(block, /jq -e '\.status == "ok" and \.db == "connected" and \.redis == "connected"'/);
      assert.match(block, /<div id="root"/);
    });
  }

  it('production: a release that fails the public check is rolled back, and only when the wrapper said success', () => {
    const block = jobs()['deploy-prod'];
    const i = block.indexOf('Roll back the release that failed verification');
    assert.ok(i > 0);
    const step = block.slice(i, i + 900);
    assert.match(step, /steps\.deploy\.outcome == 'success' && steps\.verify\.outcome == 'failure'/);
    assert.match(step, /script: lunex-deploy rollback/);
    assert.ok(block.indexOf('id: verify') < i, 'verification comes first');
  });

  it('the SSH commands wait long enough for a backup, a migration and the health wait, and stop at the first failure', () => {
    const t = workflowText();
    const n = (t.match(/uses: appleboy\/ssh-action/g) ?? []).length;
    assert.equal(n, 4);
    assert.equal((t.match(/command_timeout: 30m/g) ?? []).length, n);
    assert.equal((t.match(/script_stop: true/g) ?? []).length, n);
  });

  it('every job that moves the VPS shares one concurrency group', () => {
    const j = jobs();
    for (const name of ['deploy-prod', 'deploy-sandbox', 'rollback']) assert.match(j[name], /group: vps-deploy/);
  });

  describe('frontend build arguments', () => {
    const FULL = {
      REACT_APP_SPOT_API_URL: 'https://lunex.lunes.io',
      REACT_APP_GENESIS_HASH: `0x${'a'.repeat(64)}`,
      REACT_APP_SIGNING_DOMAIN: 'lunex.lunes.io',
      REACT_APP_FACTORY_CONTRACT: 'F',
      REACT_APP_ROUTER_CONTRACT: 'R',
      REACT_APP_WNATIVE_CONTRACT: 'W',
      REACT_APP_STAKING_CONTRACT: 'S',
      ...Object.fromEntries(MODES.map((m) => [`REACT_APP_ENABLE_${m}`, 'true'])),
    };
    const collect = (target, vars) => {
      const script = scriptOf(jobs().build, 'Collect frontend build arguments');
      const out = join(mkdtempSync(join(tmpdir(), 'lunex-args-')), 'out');
      writeFileSync(out, '');
      const r = spawnSync('bash', ['-c', script], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, TARGET: target, VARS_JSON: JSON.stringify(vars), COMMIT_SHA: 'abcdef1234567890' },
      });
      const text = readFileSync(out, 'utf8');
      return { status: r.status, err: r.stdout + r.stderr, text, args: Object.fromEntries(((text.split('LUNEX_BUILD_ARGS_EOF')[1] ?? '').match(/^[A-Z_]+=.*$/gm) ?? []).filter((l) => !l.startsWith('image=')).map((l) => l.split(/=(.*)/s).slice(0, 2))) };
    };
    const prefixed = (p, v) => Object.fromEntries(Object.entries(v).map(([k, x]) => [`${p}_${k}`, x]));

    it('production reads the PROD_ variables and builds the production image in strict mode', () => {
      const r = collect('prod', prefixed('PROD', FULL));
      assert.equal(r.status, 0, r.err);
      assert.match(r.text, /^image=frontend$/m);
      assert.equal(r.args.REACT_APP_NETWORK, 'mainnet');
      assert.equal(r.args.REACT_APP_DEV_MODE, 'false');
      assert.equal(r.args.LUNEX_FRONTEND_STRICT_BUILD, 'true');
      assert.equal(r.args.REACT_APP_SPOT_API_URL, 'https://lunex.lunes.io');
      assert.equal(r.args.REACT_APP_API_URL, 'https://lunex.lunes.io');
      assert.equal(r.args.REACT_APP_LUNES_GENESIS_HASH, FULL.REACT_APP_GENESIS_HASH);
      assert.equal(r.args.REACT_APP_VERSION, 'abcdef1');
      for (const m of MODES) assert.equal(r.args[`REACT_APP_ENABLE_${m}`], 'true');
    });

    it('sandbox reads the SANDBOX_ variables and builds the separate sandbox image', () => {
      const r = collect('sandbox', prefixed('SANDBOX', FULL));
      assert.equal(r.status, 0, r.err);
      assert.match(r.text, /^image=frontend-sandbox$/m);
      assert.equal(r.args.REACT_APP_NETWORK, 'testnet');
    });

    it('never fills a production build from a sandbox variable', () => {
      const vars = { ...prefixed('SANDBOX', FULL), ...prefixed('PROD', FULL) };
      delete vars.PROD_REACT_APP_SPOT_API_URL;
      const r = collect('prod', vars);
      assert.notEqual(r.status, 0);
      assert.match(r.err, /PROD_REACT_APP_SPOT_API_URL/);
    });

    for (const [name] of Object.entries(FULL).filter(([k]) => ['REACT_APP_SPOT_API_URL', 'REACT_APP_FACTORY_CONTRACT', 'REACT_APP_GENESIS_HASH', 'REACT_APP_ENABLE_SPOT', 'REACT_APP_ENABLE_FAUCET'].includes(k))) {
      it(`fails naming the repository variable when ${name} is not set`, () => {
        const vars = prefixed('PROD', FULL);
        delete vars[`PROD_${name}`];
        const r = collect('prod', vars);
        assert.notEqual(r.status, 0);
        assert.match(r.err, new RegExp(`PROD_${name}`));
      });
    }

    it('refuses a value that could smuggle an extra build argument', () => {
      const r = collect('prod', { ...prefixed('PROD', FULL), PROD_REACT_APP_CHAIN_NAME: 'x\nREACT_APP_DEV_MODE=true' });
      assert.notEqual(r.status, 0);
    });

    it('passes the collected arguments to the image build', () => {
      assert.match(jobs().build, /build-args: \$\{\{ steps\.fe\.outputs\.args \}\}/);
    });

    it('every REACT_APP_ARG the collector can pass is declared by the Dockerfile (single source of truth)', () => {
      const declared = [...read('Dockerfile.frontend').matchAll(/^ARG (REACT_APP_[A-Z0-9_]+)=/gm)].map((m) => m[1]);
      for (const m of MODES) assert.ok(declared.includes(`REACT_APP_ENABLE_${m}`));
      assert.match(scriptOf(jobs().build, 'Collect frontend build arguments'), /sed -n 's\/\^ARG \\\(REACT_APP_\[A-Z0-9_\]\*\\\)=\.\*\/\\1\/p' docker\/Dockerfile\.frontend/);
    });
  });
});

void DOCKER_DIR;
void sha;
