// Static infra harness for the docker/ deploy files.
//
// RUN (no install step, no daemon, no network; needs node >= 20 and the
// docker CLI with the compose plugin, used only for `docker compose config`):
//
//   node --test docker/tests/infra.test.mjs
//
// Optional strictness:
//   LUNEX_STRICT_ABI_PRESENCE=1  also fail when a required ABI file is not yet
//                                present in spot-api/abis (default: warn only,
//                                the ABI files are owned by another package).
//
// Conventions for extending this file (later infra packages):
//   - one `describe` per concern, one `it` per invariant, named after the
//     invariant (not after a ticket);
//   - render compose with `render([...files], { omit, env, profiles })`; it
//     fills every `${VAR:?}` with a dummy value so files parse offline;
//   - an invariant that is known-open and owned elsewhere is declared with
//     `{ todo: '<owner / what is needed>' }` so it stays visible but not red.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  abiFilesReferencedBySource,
  dockerfileInstructions,
  envOf,
  fileExists,
  read,
  render,
  requiredVars,
  REPO_ROOT,
} from './lib.mjs';

const PROD = 'docker-compose.prod.yml';
const SANDBOX = 'docker-compose.sandbox.yml';
const TESTNET = 'docker-compose.testnet.yml';
const DOPPLER = 'docker-compose.doppler.yml';

const mustRender = (files, opts) => {
  const r = render(files, opts);
  assert.ok(r.ok, `compose config failed for ${files.join(' + ')}:\n${r.stderr}`);
  return r.model;
};

const memLimit = (svc) => svc.mem_limit ?? svc.deploy?.resources?.limits?.memory;
const cpuLimit = (svc) => svc.cpus ?? svc.deploy?.resources?.limits?.cpus;

// ───────────────────────────────────────────────────────────────────────────
describe('compose files parse offline', () => {
  for (const f of [[PROD], [DOPPLER], [TESTNET], [PROD, SANDBOX]]) {
    it(`renders ${f.join(' + ')} with every profile enabled`, () => {
      mustRender(f);
    });
    it(`renders ${f.join(' + ')} with no profile enabled`, () => {
      mustRender(f, { profiles: [] });
    });
  }
});

// ───────────────────────────────────────────────────────────────────────────
describe('api settlement and reconciliation switches are explicit', () => {
  for (const [file, svcName] of [
    [PROD, 'api'],
    [DOPPLER, 'api'],
  ]) {
    for (const name of ['SETTLEMENT_ENABLED', 'VAULT_RECONCILIATION_ENABLED']) {
      it(`${file}: ${name} reaches ${svcName} and has no silent default`, () => {
        const model = mustRender([file], { env: { [name]: 'true' } });
        assert.equal(envOf(model.services[svcName])[name], 'true');
        assert.ok(
          requiredVars([file]).includes(name),
          `${name} must be declared with \${${name}:?...} so an unset value fails closed`,
        );
        const r = render([file], { omit: [name] });
        assert.equal(r.ok, false, `rendering without ${name} must fail`);
        assert.match(r.stderr, new RegExp(name));
      });
    }
  }

  for (const [files, svc, vars] of [
    [[TESTNET], 'api', ['SETTLEMENT_ENABLED', 'VAULT_RECONCILIATION_ENABLED']],
    [[PROD, SANDBOX], 'sandbox-api', ['SANDBOX_SETTLEMENT_ENABLED', 'SANDBOX_VAULT_RECONCILIATION_ENABLED']],
  ]) {
    it(`${files.join(' + ')}: ${svc} requires both switches explicitly`, () => {
      const model = mustRender(files);
      const e = envOf(model.services[svc]);
      assert.ok('SETTLEMENT_ENABLED' in e && 'VAULT_RECONCILIATION_ENABLED' in e);
      for (const v of vars) {
        const r = render(files, { omit: [v] });
        assert.equal(r.ok, false, `rendering without ${v} must fail`);
        assert.match(r.stderr, new RegExp(v));
      }
    });
  }

  it('prod api receives the listing contract addresses the production guards require', () => {
    const api = mustRender([PROD]).services.api;
    for (const name of ['LISTING_MANAGER_CONTRACT_ADDRESS', 'LIQUIDITY_LOCK_CONTRACT_ADDRESS']) {
      assert.ok(name in envOf(api), `${name} missing from api environment`);
    }
  });

  it('prod api never enables margin and bounds settlement concurrency explicitly', () => {
    const e = envOf(mustRender([PROD]).services.api);
    assert.notEqual(e.MARGIN_ENABLED, 'true');
    assert.ok('MARGIN_ENABLED' in e, 'MARGIN_ENABLED must be set explicitly');
    assert.ok('MAX_SETTLE_CONCURRENCY' in e);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('bridge custody seed is not injected into the public api container', () => {
  const cases = [
    [[PROD], 'api'],
    [[DOPPLER], 'api'],
    [[TESTNET], 'api'],
    [[PROD, SANDBOX], 'sandbox-api'],
  ];
  for (const [files, svc] of cases) {
    it(`${files.join(' + ')}: ${svc} has no BRIDGE_ADMIN_SEED`, () => {
      const s = mustRender(files).services[svc];
      assert.ok(s, `service ${svc} not found`);
      assert.equal('BRIDGE_ADMIN_SEED' in envOf(s), false);
    });
  }
  it('the production env template does not list BRIDGE_ADMIN_SEED as an api variable', () => {
    assert.doesNotMatch(read('.env.prod.example'), /^BRIDGE_ADMIN_SEED=/m);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('listing-relayer runs compiled code from the image', () => {
  const svc = () => mustRender([PROD]).services['listing-relayer'];

  it('does not use ts-node/npx and starts with node', () => {
    const cmd = svc().command;
    assert.ok(Array.isArray(cmd) && cmd[0] === 'node', `command must start with node, got ${JSON.stringify(cmd)}`);
    assert.doesNotMatch(JSON.stringify(cmd), /ts-node|npx/);
  });
  it('does not bind-mount any host directory', () => {
    const binds = (svc().volumes ?? []).filter((v) => v.type === 'bind');
    assert.deepEqual(binds, []);
  });
  it('has a healthcheck against its metrics port', () => {
    const hc = svc().healthcheck;
    assert.ok(hc && hc.test, 'healthcheck missing');
    assert.match(JSON.stringify(hc.test), /9471/);
  });
  it('the entry file it runs is verified to exist at image build time', () => {
    const entry = svc().command[1];
    const df = read('Dockerfile.api');
    assert.ok(df.includes(entry), `Dockerfile.api must require ${entry} in the build-time check`);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('api image contains every ABI the code loads and fails the build otherwise', () => {
  const df = read('Dockerfile.api');
  const instrs = dockerfileInstructions(df);
  const argDefault = (name) => {
    const ins = instrs.find((i) => new RegExp(`^ARG ${name}=`).test(i));
    assert.ok(ins, `ARG ${name} not found in Dockerfile.api`);
    return ins.replace(new RegExp(`^ARG ${name}=`), '').replace(/^"|"$/g, '').trim();
  };
  const checkRun = () => {
    const ins = instrs.find((i) => i.startsWith('RUN') && i.includes('REQUIRED_ABIS'));
    assert.ok(ins, 'no RUN instruction consumes REQUIRED_ABIS');
    return ins.replace(/^RUN\s+/, '');
  };

  it('lists every ABI file referenced by spot-api/src', () => {
    const listed = argDefault('REQUIRED_ABIS').split(/\s+/);
    const { names } = abiFilesReferencedBySource();
    assert.ok(names.length > 0, 'source scan found no ABI references (scan broken?)');
    for (const n of names) assert.ok(listed.includes(n), `${n} is loaded by the code but not in REQUIRED_ABIS`);
  });

  it('lists the spot settlement metadata the env template points at', () => {
    const m = read('.env.prod.example').match(/^SPOT_CONTRACT_METADATA_PATH=(.+)$/m);
    assert.ok(m, 'SPOT_CONTRACT_METADATA_PATH missing from template');
    const base = m[1].trim().split('/').pop();
    assert.ok(argDefault('REQUIRED_ABIS').split(/\s+/).includes(base), `${base} not in REQUIRED_ABIS`);
  });

  it('does not provide a lunes-dex-main path inside the image (loaders read /app/abis only)', () => {
    const { loaderMentionsFrontendTree } = abiFilesReferencedBySource();
    assert.deepEqual(loaderMentionsFrontendTree, [], 'spot-api/src must not read the frontend tree');
    assert.doesNotMatch(df.replace(/^\s*#.*$/gm, ''), /lunes-dex-main/);
  });

  it('the build-time check fails on a missing ABI and passes when all are present', () => {
    const abis = argDefault('REQUIRED_ABIS');
    const dist = argDefault('REQUIRED_DIST');
    const bundles = argDefault('REQUIRED_BUNDLES');
    const bundleBody = '{"source":{"wasm":"0x0061736d"}}';
    const run = (dir) =>
      spawnSync('sh', ['-c', checkRun()], {
        cwd: dir,
        env: { PATH: process.env.PATH, REQUIRED_ABIS: abis, REQUIRED_BUNDLES: bundles, REQUIRED_DIST: dist },
        encoding: 'utf8',
      });
    const dir = mkdtempSync(join(tmpdir(), 'lunex-abi-'));
    mkdirSync(join(dir, 'abis'));
    for (const b of bundles.split(/\s+/)) writeFileSync(join(dir, 'abis', b), bundleBody);
    for (const f of dist.split(/\s+/)) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), '// built\n');
    }
    // all but the last ABI -> must fail naming the missing file
    const files = abis.split(/\s+/);
    for (const f of files.slice(0, -1)) writeFileSync(join(dir, 'abis', f), '{"x":1}');
    const missing = run(dir);
    assert.notEqual(missing.status, 0, 'build check must fail with a missing ABI');
    assert.ok((missing.stderr + missing.stdout).includes(files[files.length - 1]));
    // empty file is as bad as a missing one
    writeFileSync(join(dir, 'abis', files[files.length - 1]), '');
    assert.notEqual(run(dir).status, 0, 'empty ABI must fail');
    // not JSON
    writeFileSync(join(dir, 'abis', files[files.length - 1]), 'not json');
    assert.notEqual(run(dir).status, 0, 'invalid JSON ABI must fail');
    // complete
    writeFileSync(join(dir, 'abis', files[files.length - 1]), '{"x":1}');
    const ok = run(dir);
    assert.equal(ok.status, 0, ok.stderr);
    // dist entry missing -> fail
    const d2 = mkdtempSync(join(tmpdir(), 'lunex-abi-'));
    mkdirSync(join(d2, 'abis'));
    for (const f of files) writeFileSync(join(d2, 'abis', f), '{"x":1}');
    for (const b of bundles.split(/\s+/)) writeFileSync(join(d2, 'abis', b), bundleBody);
    assert.notEqual(run(d2).status, 0, 'missing dist entry must fail');
  });

  it('reports ABI files that are required but not yet present in spot-api/abis', () => {
    const missing = argDefault('REQUIRED_ABIS')
      .split(/\s+/)
      .filter((f) => !fileExists(`spot-api/abis/${f}`));
    if (missing.length) {
      console.warn(`WARN required ABI files absent from spot-api/abis (owned by the ABI package): ${missing.join(', ')}`);
    }
    if (process.env.LUNEX_STRICT_ABI_PRESENCE === '1') assert.deepEqual(missing, []);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('resource limits and restart policy on every production service', () => {
  for (const file of [PROD, DOPPLER]) {
    it(`${file}: each service has memory, cpu limits and a restart policy`, () => {
      const { services } = mustRender([file]);
      const problems = [];
      for (const [name, svc] of Object.entries(services)) {
        if (!memLimit(svc)) problems.push(`${name}: no memory limit`);
        if (!cpuLimit(svc)) problems.push(`${name}: no cpu limit`);
        if (!svc.restart || svc.restart === 'no') problems.push(`${name}: no restart policy`);
      }
      assert.deepEqual(problems, []);
    });
  }
  it('prod api caps the node heap below its container memory limit', () => {
    const api = mustRender([PROD]).services.api;
    const m = /--max-old-space-size=(\d+)/.exec(envOf(api).NODE_OPTIONS ?? '');
    assert.ok(m, 'NODE_OPTIONS must set --max-old-space-size');
    assert.ok(Number(m[1]) * 1024 * 1024 < Number(memLimit(api)), 'heap cap must be below container limit');
  });
  it('prod api and admin fix the prisma pool size in DATABASE_URL', () => {
    const { services } = mustRender([PROD]);
    for (const n of ['api', 'admin']) {
      assert.match(envOf(services[n]).DATABASE_URL, /connection_limit=\d+/, `${n} DATABASE_URL`);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('image references are pinned', () => {
  const FLOATING = /(^|:)(latest)$/;
  for (const file of [PROD, DOPPLER]) {
    it(`${file}: every image has an explicit tag that is not latest`, () => {
      const { services } = mustRender([file], { env: { IMAGE_TAG: '0123abc' } });
      for (const [name, svc] of Object.entries(services)) {
        if (!svc.image) continue; // build-only service
        const ref = svc.image.split('@')[0];
        const tag = ref.includes(':') && !ref.split(':').pop().includes('/') ? ref.split(':').pop() : '';
        assert.ok(tag, `${name}: ${svc.image} has no tag`);
        assert.doesNotMatch(tag, FLOATING, `${name}: ${svc.image} uses a floating tag`);
        // exact version: major.minor.patch (postgres is versioned major.minor)
        const exact = /\d+\.\d+\.\d+/.test(tag) || tag === '0123abc' || (/(^|\/)postgres$/.test(ref.split(':')[0]) && /^\d+\.\d+/.test(tag));
        assert.ok(exact, `${name}: ${svc.image} is not pinned to an exact version`);
      }
    });
  }
  it('no deploy file defaults IMAGE_TAG to latest', () => {
    for (const f of [PROD, SANDBOX, TESTNET, DOPPLER]) {
      assert.doesNotMatch(read(f), /IMAGE_TAG:-latest/, f);
    }
  });
  it('prod requires IMAGE_TAG (rendering without it fails)', () => {
    const r = render([PROD], { omit: ['IMAGE_TAG'] });
    assert.equal(r.ok, false);
    assert.match(r.stderr, /IMAGE_TAG/);
  });
  it('Dockerfile base images carry an exact version (api, admin)', () => {
    for (const f of ['Dockerfile.api', 'Dockerfile.admin']) {
      for (const ins of dockerfileInstructions(read(f)).filter((i) => i.startsWith('FROM'))) {
        const ref = ins.split(/\s+/)[1];
        assert.match(ref, /:\d+\.\d+\.\d+(-[a-z0-9.]+)?(@sha256:[0-9a-f]{64})?$/, `${f}: ${ref}`);
      }
    }
  });
  it('digest pinning', { todo: 'needs registry access to resolve @sha256 digests; exact versions are pinned meanwhile' }, () => {
    const { services } = mustRender([PROD]);
    for (const [name, svc] of Object.entries(services)) {
      if (svc.image) assert.match(svc.image, /@sha256:[0-9a-f]{64}$/, name);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('container hardening', () => {
  it('admin image runs as a non-root user', () => {
    const user = dockerfileInstructions(read('Dockerfile.admin')).filter((i) => i.startsWith('USER'));
    assert.ok(user.length > 0 && !/^USER\s+(root|0)(:|$)/.test(user[user.length - 1]));
  });
  it('api image runs as a non-root user', () => {
    const user = dockerfileInstructions(read('Dockerfile.api')).filter((i) => i.startsWith('USER'));
    assert.ok(user.length > 0 && !/^USER\s+(root|0)(:|$)/.test(user[user.length - 1]));
  });
  it('prod app services drop all capabilities and block privilege escalation', () => {
    const { services } = mustRender([PROD]);
    for (const n of ['api', 'admin', 'listing-relayer']) {
      assert.ok((services[n].cap_drop ?? []).includes('ALL'), `${n} cap_drop`);
      assert.ok((services[n].security_opt ?? []).includes('no-new-privileges:true'), `${n} no-new-privileges`);
    }
  });
  it('prod services block privilege escalation', () => {
    const { services } = mustRender([PROD]);
    const bad = Object.entries(services)
      .filter(([, s]) => !(s.security_opt ?? []).includes('no-new-privileges:true'))
      .map(([n]) => n);
    assert.deepEqual(bad, []);
  });
  it(
    'frontend runs as a non-root user',
    { todo: 'Dockerfile.frontend and nginx.spa.conf are outside this package: needs an unprivileged nginx base listening on a high port' },
    () => {
      const user = dockerfileInstructions(read('Dockerfile.frontend')).filter((i) => i.startsWith('USER'));
      assert.ok(user.length > 0);
    },
  );
});

// ───────────────────────────────────────────────────────────────────────────
describe('admin panel', () => {
  for (const file of [PROD, DOPPLER]) {
    it(`${file}: receives SPOT_API_URL and ADMIN_SECRET`, () => {
      const e = envOf(mustRender([file]).services.admin);
      assert.ok(e.SPOT_API_URL, 'SPOT_API_URL missing');
      assert.ok(e.ADMIN_SECRET, 'ADMIN_SECRET missing');
    });
    it(`${file}: uses a database role distinct from the API role`, () => {
      const model = mustRender([file], { env: { DB_USER: 'api_role', ADMIN_DB_USER: 'panel_role' } });
      const url = envOf(model.services.admin).DATABASE_URL;
      assert.match(url, /^postgresql:\/\/panel_role:/, `admin DATABASE_URL: ${url.replace(/:[^:@]*@/, ':***@')}`);
      assert.match(envOf(model.services.api).DATABASE_URL, /^postgresql:\/\/api_role:/);
    });
    it(`${file}: is opt-in behind the admin profile`, () => {
      const model = mustRender([file], { profiles: [] });
      assert.equal('admin' in model.services, false, 'admin must not start by default');
      assert.ok('api' in model.services);
      assert.ok('nginx' in model.services, 'nginx must still render when admin is disabled');
      assert.deepEqual(mustRender([file]).services.admin.profiles, ['admin']);
    });
  }
  it('testnet admin also receives SPOT_API_URL and ADMIN_SECRET', () => {
    const e = envOf(mustRender([TESTNET]).services.admin);
    assert.ok(e.SPOT_API_URL && e.ADMIN_SECRET);
  });
  it('nginx does not hard-depend on the opt-in admin service', () => {
    const dep = mustRender([PROD], { profiles: [] }).services.nginx.depends_on ?? {};
    assert.equal(dep.admin?.required === true, false);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('sandbox, testnet and faucet isolation from production', () => {
  const prodServices = () => new Set(Object.keys(mustRender([PROD]).services));
  const sandboxNames = () => {
    const prod = prodServices();
    return Object.keys(mustRender([PROD, SANDBOX]).services).filter((n) => !prod.has(n));
  };

  it('the sandbox file adds services (sanity)', () => {
    assert.ok(sandboxNames().includes('sandbox-api'));
    assert.ok(sandboxNames().includes('faucet'));
  });
  it('every sandbox service is behind the sandbox profile', () => {
    const { services } = mustRender([PROD, SANDBOX]);
    for (const n of sandboxNames()) assert.ok((services[n].profiles ?? []).includes('sandbox'), n);
  });
  it('sandbox services do not start with the default (no profile) overlay', () => {
    const names = Object.keys(mustRender([PROD, SANDBOX], { profiles: [] }).services);
    assert.deepEqual(names.filter((n) => sandboxNames().includes(n)), []);
  });
  it('no sandbox service is attached to the production networks', () => {
    const { services } = mustRender([PROD, SANDBOX]);
    for (const n of sandboxNames()) {
      const nets = Object.keys(services[n].networks ?? {});
      assert.ok(nets.length > 0, `${n} has no network`);
      assert.equal(nets.includes('internal_network') || nets.includes('egress_network') || nets.includes('public_network'), false, `${n}: ${nets}`);
    }
  });
  it('production data services are not attached to a sandbox network', () => {
    const { services } = mustRender([PROD, SANDBOX]);
    for (const n of ['postgres', 'redis', 'api']) {
      const nets = Object.keys(services[n].networks ?? {});
      assert.deepEqual(nets.filter((x) => x.startsWith('sandbox')), [], n);
    }
  });
  it('sandbox redis needs its own password (no fallback to the production one)', () => {
    const r = render([PROD, SANDBOX], { omit: ['SANDBOX_REDIS_PASSWORD'] });
    assert.equal(r.ok, false);
    assert.match(r.stderr, /SANDBOX_REDIS_PASSWORD/);
  });
  it('sandbox services reuse no production credential variable', () => {
    const text = read(SANDBOX).replace(/^\s*#.*$/gm, '');
    assert.doesNotMatch(text, /\$\{(DB_PASSWORD|REDIS_PASSWORD|DB_USER)\b/);
  });
  it('sandbox frontend uses a different image name from production', () => {
    const { services } = mustRender([PROD, SANDBOX]);
    const repo = (s) => s.image.replace(/:[^:/]+$/, '');
    assert.notEqual(repo(services['sandbox-frontend']), repo(services.frontend));
  });
  it('testnet stack has its own compose project name (no collision with production)', () => {
    const model = mustRender([TESTNET]);
    assert.ok(model.name && model.name !== 'docker', `project name: ${model.name}`);
    assert.match(read(TESTNET), /^name:\s*lunex-testnet\s*$/m);
  });
  it('testnet frontend never reuses the production frontend image reference', () => {
    const t = mustRender([TESTNET]).services.frontend;
    const p = mustRender([PROD]).services.frontend;
    // Without an explicit image compose names it after the (distinct) project.
    if (t.image) assert.notEqual(t.image.replace(/:[^:/]+$/, ''), p.image.replace(/:[^:/]+$/, ''));
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('one env-file convention across deploy paths', () => {
  it('compose headers reference only docker/.env.{prod,sandbox,testnet} and each has a template', () => {
    for (const f of [PROD, SANDBOX, TESTNET, DOPPLER]) {
      for (const m of read(f).matchAll(/--env-file\s+(\S+)/g)) {
        const p = m[1];
        assert.match(p, /^docker\/\.env\.(prod|sandbox|testnet)$/, `${f}: ${p}`);
        assert.ok(fileExists(`${p}.example`), `${p}.example missing`);
      }
    }
  });
  it('no compose file uses the per-service env_file key', () => {
    for (const f of [PROD, SANDBOX, TESTNET, DOPPLER]) {
      assert.doesNotMatch(read(f).replace(/^\s*#.*$/gm, ''), /^\s*env_file:/m, f);
    }
  });
  it('the production compose header names the same file the template documents', () => {
    assert.match(read(PROD), /--env-file docker\/\.env\.prod\b/);
    assert.match(read('.env.prod.example'), /--env-file docker\/\.env\.prod\b/);
  });
  it('the sandbox compose header documents a prod+sandbox invocation using both env files', () => {
    assert.match(read(SANDBOX), /--env-file docker\/\.env\.prod --env-file docker\/\.env\.sandbox/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('production env template lists variable names only', () => {
  const tpl = () => read('.env.prod.example');
  const names = () => new Set([...tpl().matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));

  it('declares every required variable of the production compose', () => {
    const missing = requiredVars([PROD]).filter((v) => !names().has(v));
    assert.deepEqual(missing, []);
  });
  it('declares the explicit switches and the admin database role', () => {
    for (const v of ['SETTLEMENT_ENABLED', 'VAULT_RECONCILIATION_ENABLED', 'ADMIN_DB_USER', 'ADMIN_DB_PASSWORD', 'IMAGE_TAG']) {
      assert.ok(names().has(v), `${v} missing`);
    }
  });
  it('contains only placeholder values for secret-looking names', () => {
    const bad = [];
    for (const m of tpl().matchAll(/^([A-Z][A-Z0-9_]*(?:SEED|SECRET|PASSWORD|KEY|TOKEN|DSN))=(.*)$/gm)) {
      const v = m[2].trim();
      if (v !== '' && !/^(CHANGE_ME|change-me|<)/.test(v)) bad.push(m[1]);
    }
    assert.deepEqual(bad, []);
  });
  it('documents that the admin database role must be provisioned', () => {
    assert.match(tpl(), /ADMIN_DB_USER[\s\S]{0,400}?(provision|CREATE ROLE)|(provision|CREATE ROLE)[\s\S]{0,400}?ADMIN_DB_USER/i);
  });
});

void REPO_ROOT;
