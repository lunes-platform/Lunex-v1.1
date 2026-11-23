// Static checks of the nginx edge configs (prod / sandbox / testnet).
//
// RUN (node >= 20; nothing is started, nginx itself is not required):
//
//   node --test docker/tests/nginx.test.mjs
//
// The configs are parsed with nginx-lib.mjs (a small nginx reader that expands
// `include`s from docker/snippets and evaluates location matching, `map`s and
// allow/deny). Each `it` states one invariant of the edge.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { DOCKER_DIR, read } from './lib.mjs';
import {
  SNIPPETS_DIR,
  addHeaders,
  aclDecision,
  blocks,
  directives,
  evalMap,
  limitReqOf,
  limitZones,
  locationsOf,
  matchLocation,
  parse,
  parseFile,
  proxyHeader,
  serverNamed,
  topBlocks,
} from './nginx-lib.mjs';

const PROD_FILE = 'nginx.prod.conf';
const TESTNET_FILE = 'nginx.testnet.conf';

// Every TLS server that fronts the Lunex API / WebSocket.
const API_EDGES = [
  { label: 'prod', file: PROD_FILE, host: 'lunex.lunes.io' },
  { label: 'prod sandbox', file: PROD_FILE, host: 'lunex-sandbox.lunes.io' },
  { label: 'testnet', file: TESTNET_FILE, host: 'LUNEX_TESTNET_DOMAIN_VALUE' },
];

const trees = {};
const treeOf = (file) => (trees[file] ??= parseFile(file));
const edge = ({ file, host }) => ({ tree: treeOf(file), server: serverNamed(treeOf(file), host) });

const METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'];
const SAFE = ['GET', 'HEAD', 'OPTIONS'];
const UNSAFE = ['POST', 'PUT', 'PATCH', 'DELETE'];

/** Zone key for a request method: '' means "not counted by this zone". */
function zoneKey(tree, key, method) {
  if (key === '$binary_remote_addr' || key === '$remote_addr') return key;
  if (key.startsWith('$')) return evalMap(tree, key, method);
  throw new Error(`unsupported limit_req_zone key ${key}`);
}

/** Zones that actually count a (location, method) request. */
function appliedZones(tree, loc, method) {
  const zones = limitZones(tree);
  return limitReqOf(loc).map((l) => {
    const z = zones[l.zone];
    assert.ok(z, `limit_req uses undefined zone ${l.zone}`);
    return { ...l, ...z, key: zoneKey(tree, z.key, method) };
  }).filter((z) => z.key !== '');
}

/** Tightest sustained rate (req/s) applied to a request; Infinity = unlimited. */
const effectiveRate = (tree, loc, method) =>
  Math.min(Infinity, ...appliedZones(tree, loc, method).map((z) => z.ratePerSecond));

const PER_MINUTE = (n) => n / 60;

// ───────────────────────────────────────────────────────────────────────────
describe('the configs are readable', () => {
  for (const f of [PROD_FILE, TESTNET_FILE]) {
    it(`${f} parses, with every include resolvable`, () => {
      assert.ok(treeOf(f).length > 0);
    });
  }
  it('an include whose file is missing is an error (nginx would refuse to start)', () => {
    const empty = mkdtempSync(join(tmpdir(), 'lunex-nginx-'));
    assert.throws(() => parse(read(PROD_FILE), { snippetsDir: empty }), /does not exist/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('the proxied client address is the connecting peer, never a client-supplied chain', () => {
  for (const f of [PROD_FILE, TESTNET_FILE]) {
    const tree = () => treeOf(f);
    it(`${f}: every location that proxies sets X-Forwarded-For to $remote_addr`, () => {
      const missing = [];
      for (const server of topBlocks(tree(), 'server')) {
        for (const loc of locationsOf(server)) {
          if (directives(loc, 'proxy_pass').length === 0) continue;
          const v = proxyHeader(loc, 'X-Forwarded-For');
          if (v.length !== 1 || v[0] !== '$remote_addr') {
            missing.push(`${directives(server, 'server_name')[0]?.[0]} ${loc.args.join(' ')}: ${JSON.stringify(v)}`);
          }
        }
      }
      assert.deepEqual(missing, []);
    });
    it(`${f}: no directive forwards or keys on a header the client controls`, () => {
      const text = read(f).replace(/^\s*#.*$/gm, '');
      assert.doesNotMatch(text, /\$proxy_add_x_forwarded_for|\$http_x_forwarded_for|\$http_x_real_ip|\$http_cf_connecting_ip/i);
    });
    it(`${f}: every rate-limit key derives from the peer address`, () => {
      const allowed = new Set(['$binary_remote_addr', '$remote_addr']);
      const maps = new Map(topBlocks(tree(), 'map').map((m) => [m.args[1], m]));
      for (const z of Object.values(limitZones(tree()))) {
        if (allowed.has(z.key)) continue;
        const m = maps.get(z.key);
        assert.ok(m, `zone ${z.name}: key ${z.key} is neither the peer address nor a map of it`);
        for (const e of m.children) {
          const v = e.args[0] ?? '';
          assert.ok(v === '' || allowed.has(v), `zone ${z.name}: map value ${v}`);
        }
      }
    });
  }

  for (const e of API_EDGES) {
    it(`${e.label}: /ws forwards the real client address and scheme so the API counts per client`, () => {
      const { server } = edge(e);
      const ws = locationsOf(server).find((l) => l.args[0] === '/ws');
      assert.ok(ws, '/ws location missing');
      assert.deepEqual(proxyHeader(ws, 'X-Forwarded-For'), ['$remote_addr']);
      assert.deepEqual(proxyHeader(ws, 'X-Real-IP'), ['$remote_addr']);
      assert.deepEqual(proxyHeader(ws, 'X-Forwarded-Proto'), ['$scheme']);
      assert.deepEqual(proxyHeader(ws, 'Upgrade'), ['$http_upgrade']);
      assert.deepEqual(proxyHeader(ws, 'Connection'), ['upgrade']);
    });
    it(`${e.label}: /ws keeps its per-address connection cap`, () => {
      const { server } = edge(e);
      const ws = locationsOf(server).find((l) => l.args[0] === '/ws');
      assert.ok(directives(ws, 'limit_conn').some((a) => a[0] === 'conn_limit' && Number(a[1]) <= 10));
    });
  }

  it('the real-IP snippet trusts CIDR ranges only and reads a single header', () => {
    const nodes = parse(readFileSync(join(SNIPPETS_DIR, 'cloudflare-realip.conf'), 'utf8'));
    const from = nodes.filter((n) => n.name === 'set_real_ip_from');
    assert.ok(from.length > 0);
    for (const n of from) assert.match(n.args[0], /^[0-9a-fA-F:.]+\/\d{1,3}$/);
    assert.deepEqual(nodes.filter((n) => n.name === 'real_ip_header').map((n) => n.args[0]), ['CF-Connecting-IP']);
    assert.equal(nodes.filter((n) => n.name === 'real_ip_recursive').length, 0);
  });
  it('the real-IP include point is documented next to the rate-limit zones that depend on it', () => {
    for (const f of [PROD_FILE, TESTNET_FILE]) {
      assert.match(read(f), /#\s*include \/etc\/nginx\/snippets\/cloudflare-realip\.conf;/, f);
    }
  });
  it('refresh-cloudflare-ips.sh is valid shell', () => {
    const r = spawnSync('bash', ['-n', join(DOCKER_DIR, 'refresh-cloudflare-ips.sh')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('rate limits are split by route class', () => {
  const MARKET_READS = [
    '/api/v1/pairs',
    '/api/v1/pairs/LUNES-LUSDT',
    '/api/v1/orderbook/LUNES-LUSDT',
    '/api/v1/trades/LUNES-LUSDT',
    '/api/v1/candles/LUNES-LUSDT',
    '/api/v1/markets',
    '/api/v1/tokens',
  ];

  for (const e of API_EDGES) {
    describe(e.label, () => {
      it('defines a read zone and a write zone keyed by request method', () => {
        const { tree } = edge(e);
        const zones = limitZones(tree);
        assert.ok(zones.api_read && zones.api_write, 'api_read / api_write zones missing');
        for (const m of SAFE) {
          assert.notEqual(zoneKey(tree, zones.api_read.key, m), '', `api_read must count ${m}`);
          assert.equal(zoneKey(tree, zones.api_write.key, m), '', `api_write must not count ${m}`);
        }
        for (const m of UNSAFE) {
          assert.equal(zoneKey(tree, zones.api_read.key, m), '', `api_read must not count ${m}`);
          assert.notEqual(zoneKey(tree, zones.api_write.key, m), '', `api_write must count ${m}`);
        }
      });

      it('reads get a generous sustained rate and writes a stricter one', () => {
        const zones = limitZones(edge(e).tree);
        assert.ok(zones.api_read.ratePerSecond >= 10, `read rate ${zones.api_read.ratePerSecond}/s`);
        assert.ok(zones.api_write.ratePerSecond <= 5, `write rate ${zones.api_write.ratePerSecond}/s`);
        assert.ok(zones.api_write.ratePerSecond < zones.api_read.ratePerSecond);
      });

      it('public market-data reads are not held to the old 60 requests per minute', () => {
        const { tree, server } = edge(e);
        for (const path of MARKET_READS) {
          const loc = matchLocation(server, path);
          assert.ok(loc, path);
          const rate = effectiveRate(tree, loc, 'GET');
          assert.ok(rate >= 10, `GET ${path}: ${rate}/s`);
          assert.ok(Number.isFinite(rate), `GET ${path} must still be limited`);
        }
      });

      it('every API method on every API path is limited, and writes are stricter than reads', () => {
        const { tree, server } = edge(e);
        const paths = [...MARKET_READS, '/api/v1/orders', '/api/v1/orders/abc', '/api/v1/balances', '/api/v1/trade/swap', '/api/v1/user/favorites', '/api/v1/auth/session'];
        for (const path of paths) {
          const loc = matchLocation(server, path);
          for (const m of METHODS) {
            assert.ok(Number.isFinite(effectiveRate(tree, loc, m)), `${m} ${path} is unlimited`);
          }
          const readRate = effectiveRate(tree, loc, 'GET');
          for (const m of UNSAFE) {
            assert.ok(effectiveRate(tree, loc, m) <= readRate, `${m} ${path} must not be looser than GET`);
            assert.ok(effectiveRate(tree, loc, m) <= 10, `${m} ${path}: ${effectiveRate(tree, loc, m)}/s`);
          }
        }
      });

      it('order writes keep their dedicated limit and order reads use the read class', () => {
        const { tree, server } = edge(e);
        const loc = matchLocation(server, '/api/v1/orders');
        assert.ok(effectiveRate(tree, loc, 'POST') <= 10);
        assert.ok(effectiveRate(tree, loc, 'DELETE') <= 10);
        assert.ok(effectiveRate(tree, loc, 'GET') >= 10);
      });

      it('session/auth endpoints stay on the strict per-minute limit', () => {
        const { tree, server } = edge(e);
        for (const path of ['/api/v1/auth/session', '/api/v1/auth']) {
          for (const m of ['GET', 'POST']) {
            assert.ok(effectiveRate(tree, matchLocation(server, path), m) <= PER_MINUTE(10), `${m} ${path}`);
          }
        }
      });

      it('favourites under /api/v1/user are ordinary reads/writes, not credential endpoints', () => {
        const { tree, server } = edge(e);
        const loc = matchLocation(server, '/api/v1/user/favorites');
        assert.ok(effectiveRate(tree, loc, 'GET') >= 10);
      });

      it('nothing under /api/ still runs on the 60 requests per minute global bucket', () => {
        const { tree, server } = edge(e);
        for (const loc of locationsOf(server)) {
          if (!/\/api\//.test(loc.args.join(' '))) continue;
          for (const l of limitReqOf(loc)) {
            assert.notEqual(l.zone, 'api_global', `${loc.args.join(' ')} uses api_global`);
          }
        }
        void tree;
      });

      it('/health is cheap to serve: own rate-limit zone, GET/HEAD only, not the global bucket', () => {
        const { tree, server } = edge(e);
        const loc = locationsOf(server).find((l) => l.args.join(' ') === '= /health');
        assert.ok(loc, '/health location missing');
        const used = limitReqOf(loc);
        assert.ok(used.length > 0, '/health has no limit_req');
        assert.ok(!used.some((l) => l.zone === 'api_global'));
        const z = limitZones(tree)[used[0].zone];
        assert.equal(z.key, '$binary_remote_addr');
        assert.ok(z.ratePerSecond <= 10, `health rate ${z.ratePerSecond}/s`);
        assert.equal(directives(loc, 'limit_req_status')[0]?.[0], '429');
        const except = blocks(loc, 'limit_except')[0];
        assert.ok(except && except.args.includes('GET') && except.args.includes('HEAD'), 'limit_except GET HEAD missing');
        assert.deepEqual(directives(except, 'deny'), [['all']]);
      });
    });
  }
});

// ───────────────────────────────────────────────────────────────────────────
describe('the admin console is not reachable from the internet by default', () => {
  const PATHS = [
    '/admin',
    '/admin/',
    '/admin/login',
    '/admin/listings',
    '/admin/_next/static/chunks/main.js',
    '/admin/api/auth/session',
    '/admin/api/auth/callback/credentials',
  ];
  const INTERNET = ['203.0.113.9', '198.51.100.7', '8.8.8.8'];
  const BASELINE_HEADERS = [
    'strict-transport-security',
    'x-frame-options',
    'x-content-type-options',
    'referrer-policy',
    'content-security-policy',
    'x-robots-tag',
  ];

  const prod = () => edge({ file: PROD_FILE, host: 'lunex.lunes.io' });

  it('the committed allowlist is empty: no network is allowed until the operator adds one', () => {
    const nodes = parse(readFileSync(join(SNIPPETS_DIR, 'admin-allow.conf'), 'utf8'));
    assert.deepEqual(nodes, []);
  });

  it('with the committed allowlist every address is denied on every admin path', () => {
    const { server } = prod();
    for (const p of PATHS) {
      const loc = matchLocation(server, p);
      assert.ok(loc && /\/admin/.test(loc.args.join(' ')), `${p} is not handled by an /admin location`);
      for (const ip of [...INTERNET, '127.0.0.1', '10.1.2.3', '172.18.0.5']) {
        assert.equal(aclDecision(loc, ip), 'deny', `${p} from ${ip}`);
      }
    }
  });

  it('an operator allowlist opens exactly the listed network (and an address outside stays denied)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lunex-snippets-'));
    for (const f of readdirSync(SNIPPETS_DIR)) copyFileSync(join(SNIPPETS_DIR, f), join(dir, f));
    writeFileSync(join(dir, 'admin-allow.conf'), 'allow 198.51.100.0/24;\n');
    const tree = parse(read(PROD_FILE), { snippetsDir: dir });
    const server = serverNamed(tree, 'lunex.lunes.io');
    for (const p of PATHS) {
      const loc = matchLocation(server, p);
      assert.equal(aclDecision(loc, '198.51.100.7'), 'allow', p);
      assert.equal(aclDecision(loc, '203.0.113.9'), 'deny', p);
    }
  });

  it('a missing allowlist file stops nginx from starting instead of opening the admin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lunex-snippets-'));
    for (const f of readdirSync(SNIPPETS_DIR)) if (f !== 'admin-allow.conf') copyFileSync(join(SNIPPETS_DIR, f), join(dir, f));
    assert.throws(() => parse(read(PROD_FILE), { snippetsDir: dir }), /admin-allow\.conf/);
  });

  it('the admin console has its own security headers on every admin path', () => {
    const { server } = prod();
    for (const p of PATHS) {
      const h = addHeaders(matchLocation(server, p));
      for (const name of BASELINE_HEADERS) assert.ok(name in h, `${p}: ${name} missing`);
      assert.equal(h['x-frame-options'], 'DENY');
      assert.match(h['content-security-policy'], /default-src 'self'/);
      assert.match(h['content-security-policy'], /frame-ancestors 'none'/);
      assert.match(h['content-security-policy'], /object-src 'none'/);
      assert.match(h['content-security-policy'], /base-uri 'self'/);
      assert.doesNotMatch(h['content-security-policy'], /unsafe-eval|\*/);
      assert.match(h['x-robots-tag'], /noindex/);
    }
  });

  it('the admin uses its own rate-limit zones (not the public frontend one) and a tight login limit', () => {
    const { tree, server } = prod();
    const zones = limitZones(tree);
    for (const p of PATHS) {
      const used = limitReqOf(matchLocation(server, p));
      assert.ok(used.length > 0 && used.every((l) => l.zone !== 'frontend' && l.zone !== 'api_global'), p);
    }
    const login = matchLocation(server, '/admin/api/auth/callback/credentials');
    const loginZone = limitReqOf(login)[0].zone;
    assert.ok(zones[loginZone].ratePerSecond <= PER_MINUTE(12), `login zone ${loginZone}`);
    const page = matchLocation(server, '/admin/login');
    assert.ok(zones[limitReqOf(page)[0].zone].ratePerSecond > zones[loginZone].ratePerSecond);
  });

  it('the upstream is resolved at request time, so a stack without the admin profile still boots', () => {
    const { tree, server } = prod();
    const staticAdmin = topBlocks(tree, 'upstream').filter((u) => directives(u, 'server').some((a) => /^admin(:|$)/.test(a[0])));
    assert.deepEqual(staticAdmin.map((u) => u.args[0]), [], 'a static upstream to admin prevents nginx from starting when it is absent');
    for (const p of PATHS) {
      const loc = matchLocation(server, p);
      assert.deepEqual(directives(loc, 'resolver')[0]?.slice(0, 1), ['127.0.0.11'], `${p}: resolver`);
      assert.deepEqual(directives(loc, 'set').find((a) => a[0] === '$admin_upstream'), ['$admin_upstream', 'http://admin:3001']);
    }
  });

  it('the /admin prefix is passed through unchanged (the console is served under /admin)', () => {
    const { server } = prod();
    for (const p of PATHS) {
      const loc = matchLocation(server, p);
      // a variable proxy_pass without a URI part forwards the request URI as received
      assert.deepEqual(directives(loc, 'proxy_pass'), [['$admin_upstream']], p);
    }
  });

  it('admin requests forward the real client address and original host/scheme', () => {
    const { server } = prod();
    const loc = matchLocation(server, '/admin/login');
    assert.deepEqual(proxyHeader(loc, 'X-Forwarded-For'), ['$remote_addr']);
    assert.deepEqual(proxyHeader(loc, 'X-Forwarded-Proto'), ['$scheme']);
    assert.deepEqual(proxyHeader(loc, 'Host'), ['$host']);
  });

  it('no other location can serve an /admin path (the SPA catch-all must not answer it)', () => {
    const { server } = prod();
    for (const p of PATHS) {
      assert.notEqual(matchLocation(server, p).args.join(' '), '/', p);
    }
  });

  it('testnet: the admin is allowlist-gated, ends in deny all and has the same headers', () => {
    const { server } = edge({ file: TESTNET_FILE, host: 'LUNEX_TESTNET_DOMAIN_VALUE' });
    for (const p of ['/admin', '/admin/login', '/admin/_next/static/a.js']) {
      const loc = matchLocation(server, p);
      assert.match(loc.args.join(' '), /\/admin/);
      const rules = (loc.children ?? []).filter((n) => n.name === 'allow' || n.name === 'deny').map((n) => `${n.name} ${n.args[0]}`);
      assert.equal(rules.at(-1), 'deny all', p);
      assert.ok(!rules.includes('allow 0.0.0.0/0') && !rules.includes('allow all'));
      const h = addHeaders(loc);
      for (const name of BASELINE_HEADERS) assert.ok(name in h, `${p}: ${name} missing`);
      assert.equal(aclDecision(loc, '203.0.113.9'), 'deny', 'admin_allow_cidr placeholder must not open the world');
    }
  });
});

