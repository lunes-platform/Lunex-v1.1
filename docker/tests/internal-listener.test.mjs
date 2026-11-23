// Static harness: the API's internal listener, the services that use it, and
// the contract metadata the API image must carry.
//
//   node --test docker/tests/internal-listener.test.mjs
//
// No daemon, no network. Compose files are rendered with `docker compose
// config` (offline); everything else is read as text.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { DOCKER_DIR, dockerfileInstructions, envOf, read, render } from './lib.mjs';

const PROD = 'docker-compose.prod.yml';
const SANDBOX = 'docker-compose.sandbox.yml';
const TESTNET = 'docker-compose.testnet.yml';
const DOPPLER = 'docker-compose.doppler.yml';

const mustRender = (files, opts) => {
  const r = render(files, opts);
  assert.ok(r.ok, `compose config failed for ${files.join(' + ')}:\n${r.stderr}`);
  return r.model;
};

const asPort = (v) => Number(String(v));
const hostPorts = (svc) => (svc.ports ?? []).flatMap((p) => [Number(p.target), Number(p.published)]).filter(Number.isFinite);
const urlPort = (u) => Number(new URL(u).port);

// Every deploy path that runs the API, with the consumers it ships.
const STACKS = [
  { files: [PROD], api: 'api', port: 'PORT', consumers: ['listing-relayer', 'admin'] },
  { files: [TESTNET], api: 'api', port: 'PORT', consumers: ['admin'] },
  { files: [DOPPLER], api: 'api', port: 'PORT', consumers: ['admin'] },
];

// ───────────────────────────────────────────────────────────────────────────
describe('api internal listener is configured and never published', () => {
  for (const { files, api } of [...STACKS, { files: [PROD, SANDBOX], api: 'sandbox-api' }]) {
    it(`${files.join(' + ')}: ${api} sets INTERNAL_HTTP_PORT distinct from PORT and WS_PORT`, () => {
      const e = envOf(mustRender(files).services[api]);
      const internal = asPort(e.INTERNAL_HTTP_PORT);
      assert.ok(Number.isInteger(internal) && internal > 0 && internal < 65536, `INTERNAL_HTTP_PORT=${e.INTERNAL_HTTP_PORT}`);
      assert.notEqual(internal, asPort(e.PORT));
      assert.notEqual(internal, asPort(e.WS_PORT));
    });
  }

  it('prod api uses 4002', () => {
    assert.equal(asPort(envOf(mustRender([PROD]).services.api).INTERNAL_HTTP_PORT), 4002);
  });

  for (const file of [PROD, TESTNET, DOPPLER, SANDBOX]) {
    it(`${file}: no service publishes or exposes a port equal to an INTERNAL_HTTP_PORT`, () => {
      const files = file === SANDBOX ? [PROD, SANDBOX] : [file];
      const { services } = mustRender(files);
      const internals = new Set(
        Object.values(services)
          .map((s) => envOf(s).INTERNAL_HTTP_PORT)
          .filter(Boolean)
          .map(asPort),
      );
      assert.ok(internals.size > 0, 'no INTERNAL_HTTP_PORT declared');
      for (const [name, svc] of Object.entries(services)) {
        for (const p of hostPorts(svc)) assert.ok(!internals.has(p), `${name} publishes ${p} (internal listener port)`);
        for (const p of svc.expose ?? []) assert.ok(!internals.has(asPort(p)), `${name} exposes ${p} (internal listener port)`);
      }
    });
    it(`${file}: the text has no ports: entry naming the internal port`, () => {
      const text = read(file);
      const ports = [...text.matchAll(/^\s*INTERNAL_HTTP_PORT:\s*["']?(\d+)/gm)].map((m) => m[1]);
      for (const p of ports) {
        assert.doesNotMatch(text, new RegExp(`^\\s*-\\s*["']?(?:[\\d.]+:)?${p}:\\d+["']?\\s*$`, 'm'), `port ${p} appears as a published mapping`);
        assert.doesNotMatch(text, new RegExp(`^\\s*-\\s*["']?(?:[\\d.]+:)?\\d+:${p}["']?\\s*$`, 'm'), `port ${p} appears as a container-side mapping`);
      }
    });
  }

  it('the api image does not EXPOSE a second HTTP port for the internal listener', () => {
    const expose = dockerfileInstructions(read('Dockerfile.api')).filter((i) => i.startsWith('EXPOSE'));
    assert.ok(expose.length > 0);
    assert.doesNotMatch(expose.join(' '), /4002/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('service-to-service callers use the internal port', () => {
  for (const { files, api, consumers } of STACKS) {
    const model = () => mustRender(files, { profiles: ['*'] });
    for (const name of consumers) {
      it(`${files.join(' + ')}: ${name} SPOT_API_URL targets http://${api}:<INTERNAL_HTTP_PORT>`, () => {
        const { services } = model();
        const internal = asPort(envOf(services[api]).INTERNAL_HTTP_PORT);
        const url = envOf(services[name]).SPOT_API_URL;
        assert.ok(url, `${name} has no SPOT_API_URL`);
        const u = new URL(url);
        assert.equal(u.protocol, 'http:');
        assert.equal(u.hostname, api);
        assert.equal(Number(u.port), internal, `${name} SPOT_API_URL=${url}`);
      });
    }
  }

  it('prod admin keeps the public API URL for browser-facing config, not the internal one', () => {
    const e = envOf(mustRender([PROD], { profiles: ['*'] }).services.admin);
    assert.notEqual(urlPort(e.NEXT_PUBLIC_API_URL), 4002);
  });

  it('no deploy file points a SPOT_API_URL at the public API port', () => {
    for (const f of [PROD, TESTNET, DOPPLER]) {
      assert.doesNotMatch(read(f), /^\s*SPOT_API_URL:\s*["']?http:\/\/api:4000/m, `${f} sends server-to-server calls to the public port`);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('api probes use the internal port where the public port would redirect', () => {
  it('prod api healthcheck hits the internal port', () => {
    const hc = JSON.stringify(mustRender([PROD]).services.api.healthcheck.test);
    assert.match(hc, /:4002\/health/);
    assert.doesNotMatch(hc, /:4000\//);
  });
  it('testnet and doppler api healthchecks hit the internal port', () => {
    for (const f of [TESTNET, DOPPLER]) {
      const hc = JSON.stringify(mustRender([f]).services.api.healthcheck.test);
      assert.match(hc, /:4002\/health/, f);
    }
  });
  it('the sandbox api healthcheck hits its internal port', () => {
    const { services } = mustRender([PROD, SANDBOX]);
    const internal = asPort(envOf(services['sandbox-api']).INTERNAL_HTTP_PORT);
    assert.match(JSON.stringify(services['sandbox-api'].healthcheck.test), new RegExp(`:${internal}/health`));
  });
  it('the image HEALTHCHECK follows INTERNAL_HTTP_PORT and falls back to PORT', () => {
    const hc = dockerfileInstructions(read('Dockerfile.api')).find((i) => i.startsWith('HEALTHCHECK'));
    assert.ok(hc);
    assert.match(hc, /INTERNAL_HTTP_PORT/);
  });
  it('prometheus scrapes the api on the internal port', () => {
    const prom = read('prometheus.yml');
    const m = prom.match(/job_name: lunex_api\s+static_configs:\s+- targets: \['([^']+)'\]/);
    assert.ok(m, 'lunex_api job not found');
    assert.equal(m[1], 'api:4002');
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('nginx never reaches the internal listener', () => {
  it('no nginx file or snippet references the internal port', () => {
    const files = [
      ...readdirSync(DOCKER_DIR).filter((f) => /^nginx[^/]*\.conf$/.test(f)),
      ...readdirSync(join(DOCKER_DIR, 'snippets')).map((f) => `snippets/${f}`),
    ];
    assert.ok(files.length >= 4, `expected nginx files, found ${files.join(', ')}`);
    const ports = new Set(['4002', '4012']);
    for (const m of read(PROD).matchAll(/INTERNAL_HTTP_PORT:\s*["']?(\d+)/g)) ports.add(m[1]);
    for (const m of read(SANDBOX).matchAll(/INTERNAL_HTTP_PORT:\s*["']?(\d+)/g)) ports.add(m[1]);
    for (const f of files) {
      const text = read(f);
      for (const p of ports) {
        assert.doesNotMatch(text, new RegExp(`(?:api|127\\.0\\.0\\.1|localhost):${p}\\b`), `${f} references :${p}`);
        assert.doesNotMatch(text, /INTERNAL_HTTP_PORT/, `${f} mentions INTERNAL_HTTP_PORT`);
      }
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('api image carries the contract metadata and has no frontend-tree link', () => {
  const df = read('Dockerfile.api');
  const instrs = dockerfileInstructions(df);
  const argDefault = (name) => {
    const ins = instrs.find((i) => new RegExp(`^ARG ${name}=`).test(i));
    assert.ok(ins, `ARG ${name} not found in Dockerfile.api`);
    return ins.replace(new RegExp(`^ARG ${name}=`), '').replace(/^"|"$/g, '').trim();
  };

  it('REQUIRED_ABIS is exactly the ten metadata files', () => {
    assert.deepEqual(
      argDefault('REQUIRED_ABIS').split(/\s+/).sort(),
      [
        'AsymmetricPair.json',
        'CopyVault.json',
        'Factory.json',
        'LiquidityLock.json',
        'ListingManager.json',
        'Pair.json',
        'Router.json',
        'SpotSettlement.json',
        'Staking.json',
        'WNative.json',
      ],
    );
  });
  it('the AsymmetricPair.contract bundle is required', () => {
    assert.ok(argDefault('REQUIRED_BUNDLES').split(/\s+/).includes('AsymmetricPair.contract'));
  });
  it('the listing relayer worker is required build output', () => {
    assert.ok(argDefault('REQUIRED_DIST').split(/\s+/).includes('dist/workers/listing-relayer.js'));
  });
  it('nothing links or creates the lunes-dex-main tree inside the image', () => {
    const code = instrs.filter((i) => !i.startsWith('#')).join('\n');
    assert.doesNotMatch(code, /lunes-dex-main/);
    assert.doesNotMatch(code, /\bln\s+-s/);
    assert.doesNotMatch(df.replace(/^\s*#.*$/gm, ''), /lunes-dex-main/);
  });

  const checkRun = () => {
    const ins = instrs.find((i) => i.startsWith('RUN') && i.includes('REQUIRED_BUNDLES'));
    assert.ok(ins, 'no RUN instruction consumes REQUIRED_BUNDLES');
    return ins.replace(/^RUN\s+/, '');
  };
  it('the build check requires a bundle with a non-empty source.wasm', () => {
    const abis = argDefault('REQUIRED_ABIS');
    const bundles = argDefault('REQUIRED_BUNDLES');
    const dist = argDefault('REQUIRED_DIST');
    const dir = mkdtempSync(join(tmpdir(), 'lunex-bundle-'));
    mkdirSync(join(dir, 'abis'));
    mkdirSync(join(dir, 'dist/workers'), { recursive: true });
    writeFileSync(join(dir, dist), '// built\n');
    for (const f of abis.split(/\s+/)) writeFileSync(join(dir, 'abis', f), '{"x":1}');
    const run = () =>
      spawnSync('sh', ['-c', checkRun()], {
        cwd: dir,
        env: { PATH: process.env.PATH, REQUIRED_ABIS: abis, REQUIRED_BUNDLES: bundles, REQUIRED_DIST: dist },
        encoding: 'utf8',
      });
    const bundle = join(dir, 'abis', 'AsymmetricPair.contract');
    const missing = run();
    assert.notEqual(missing.status, 0, 'missing bundle must fail');
    assert.match(missing.stderr + missing.stdout, /AsymmetricPair\.contract/);
    writeFileSync(bundle, 'not json');
    assert.notEqual(run().status, 0, 'invalid JSON bundle must fail');
    writeFileSync(bundle, '{"source":{"hash":"0x1"}}');
    assert.notEqual(run().status, 0, 'bundle without source.wasm must fail');
    writeFileSync(bundle, '{"source":{"wasm":""}}');
    assert.notEqual(run().status, 0, 'bundle with empty source.wasm must fail');
    writeFileSync(bundle, '{"source":{"wasm":"0x0061736d"}}');
    const ok = run();
    assert.equal(ok.status, 0, ok.stderr);
    // a missing LiquidityLock.json still fails
    writeFileSync(join(dir, 'abis', 'LiquidityLock.json'), '');
    assert.notEqual(run().status, 0, 'empty LiquidityLock.json must fail');
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('environment examples declare the new api variables', () => {
  const declared = (f) => new Set([...read(f).matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
  const NEW = [
    'INTERNAL_HTTP_PORT',
    'SOCIAL_ANALYTICS_ADDRESSES_PATH',
    'ALLOW_QUERY_SIGNED_READS',
    'ASYMMETRIC_CONTRACT_BUNDLE_PATH',
    'LISTING_MANAGER_METADATA_PATH',
    'LIQUIDITY_LOCK_METADATA_PATH',
    'SPOT_CONTRACT_METADATA_PATH',
  ];

  it('.env.prod.example declares every new variable', () => {
    const names = declared('.env.prod.example');
    for (const v of NEW) assert.ok(names.has(v), `${v} missing from .env.prod.example`);
  });
  it('.env.prod.example keeps the internal port at 4002 and signed reads off the query string', () => {
    const t = read('.env.prod.example');
    assert.match(t, /^INTERNAL_HTTP_PORT=4002$/m);
    assert.match(t, /^ALLOW_QUERY_SIGNED_READS=false$/m);
  });
  it('the sandbox example declares its internal port', () => {
    assert.ok(declared('.env.sandbox.example').has('SANDBOX_INTERNAL_HTTP_PORT'));
  });
  it('the production api and relayer receive the new variables from the environment', () => {
    const { services } = mustRender([PROD]);
    for (const v of ['INTERNAL_HTTP_PORT', 'SOCIAL_ANALYTICS_ADDRESSES_PATH', 'ALLOW_QUERY_SIGNED_READS', 'ASYMMETRIC_CONTRACT_BUNDLE_PATH', 'LISTING_MANAGER_METADATA_PATH', 'LIQUIDITY_LOCK_METADATA_PATH']) {
      assert.ok(v in envOf(services.api), `${v} not wired into the api service`);
    }
    for (const v of ['LISTING_MANAGER_METADATA_PATH', 'LIQUIDITY_LOCK_METADATA_PATH']) {
      assert.ok(v in envOf(services['listing-relayer']), `${v} not wired into listing-relayer`);
    }
  });
  it('signed reads from the query string are off unless set explicitly', () => {
    assert.notEqual(envOf(mustRender([PROD]).services.api).ALLOW_QUERY_SIGNED_READS, 'true');
  });
});
