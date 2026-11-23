// Minimal, dependency-free nginx configuration reader used by nginx.test.mjs.
//
// nginx is not installed on the machines that run this harness, so the
// invariants are checked on a parsed tree of the config text instead of on a
// running server. The reader understands exactly what the Lunex configs use:
// comments, quoted strings, blocks, `include` of files under docker/snippets
// (expanded in place, the way nginx would), `map` blocks, location matching
// (=, ^~, ~, ~*, prefix) and allow/deny evaluation. It deliberately throws on
// anything it cannot read, so a syntax slip fails the test instead of passing
// silently.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DOCKER_DIR } from './lib.mjs';

export const SNIPPETS_DIR = join(DOCKER_DIR, 'snippets');
const SNIPPETS_MOUNT = '/etc/nginx/snippets/';

/** `${NAME}` (envsubst placeholders) -> `NAME_VALUE`, so braces never reach the tokenizer. */
const stripEnvsubst = (text) => text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '$1_VALUE');

export function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '#') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === ';' || c === '{' || c === '}') {
      tokens.push({ t: c });
      i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let v = '';
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\' && j + 1 < text.length) {
          v += text[j + 1];
          j += 2;
        } else {
          v += text[j++];
        }
      }
      if (j >= text.length) throw new Error('unterminated quoted string in nginx config');
      tokens.push({ t: 'w', v, quoted: true });
      i = j + 1;
    } else {
      let j = i;
      while (j < text.length && !/[\s;{}]/.test(text[j]) && text[j] !== '"' && text[j] !== "'") j++;
      tokens.push({ t: 'w', v: text.slice(i, j) });
      i = j;
    }
  }
  return tokens;
}

/**
 * Parse config text into nodes { name, args, children|null }.
 * `include <snippets mount>/x.conf;` is replaced by the parsed content of
 * `<snippetsDir>/x.conf`; a missing file throws (nginx refuses to start too).
 */
export function parse(text, { snippetsDir = SNIPPETS_DIR } = {}) {
  const tokens = tokenize(stripEnvsubst(text));
  let pos = 0;

  const block = (closing) => {
    const nodes = [];
    for (;;) {
      if (pos >= tokens.length) {
        if (closing) throw new Error('missing closing brace in nginx config');
        return nodes;
      }
      if (tokens[pos].t === '}') {
        if (!closing) throw new Error('unexpected closing brace in nginx config');
        pos++;
        return nodes;
      }
      const words = [];
      while (pos < tokens.length && tokens[pos].t === 'w') words.push(tokens[pos++]);
      if (words.length === 0) throw new Error(`unexpected token ${tokens[pos]?.t} in nginx config`);
      const name = words[0].v;
      const args = words.slice(1).map((w) => w.v);
      const end = tokens[pos++];
      if (!end) throw new Error(`directive "${name}" is not terminated`);
      if (end.t === ';') {
        if (name === 'include') {
          nodes.push(...includeNodes(args[0], snippetsDir));
        } else {
          nodes.push({ name, args, children: null });
        }
      } else if (end.t === '{') {
        nodes.push({ name, args, children: block(true) });
      } else {
        throw new Error(`directive "${name}" is followed by an unexpected "}"`);
      }
    }
  };
  return block(false);
}

function includeNodes(target, snippetsDir) {
  if (!target.startsWith(SNIPPETS_MOUNT)) {
    throw new Error(`include ${target}: only ${SNIPPETS_MOUNT}* is supported by this reader`);
  }
  const file = join(snippetsDir, target.slice(SNIPPETS_MOUNT.length));
  if (!existsSync(file)) throw new Error(`include ${target}: ${file} does not exist (nginx would not start)`);
  return parse(readFileSync(file, 'utf8'), { snippetsDir });
}

export function parseFile(dockerRelative, opts) {
  return parse(readFileSync(join(DOCKER_DIR, dockerRelative), 'utf8'), opts);
}

// ── tree helpers ─────────────────────────────────────────────────────────────
export const directives = (node, name) =>
  (node.children ?? []).filter((n) => n.name === name).map((n) => n.args);
export const blocks = (node, name) => (node.children ?? []).filter((n) => n.name === name && n.children);
export const topBlocks = (tree, name) => tree.filter((n) => n.name === name && n.children);

export const serverNamed = (tree, serverName, { tls = true } = {}) => {
  const hit = topBlocks(tree, 'server').find(
    (s) =>
      directives(s, 'server_name').some((a) => a.includes(serverName)) &&
      directives(s, 'listen').some((a) => a.includes('443') === tls),
  );
  if (!hit) throw new Error(`server ${serverName} (${tls ? 'tls' : 'plain'}) not found`);
  return hit;
};

export const locationsOf = (server) => blocks(server, 'location');

/** The modifier and pattern of a location node. */
export function locationKey(loc) {
  const [a, b] = loc.args;
  if (['=', '^~', '~', '~*'].includes(a)) return { mod: a, pattern: b };
  return { mod: '', pattern: a };
}

/** nginx's location selection for a (normalised) request path. */
export function matchLocation(server, path) {
  const locs = locationsOf(server).filter((l) => !l.args[0].startsWith('@'));
  const exact = locs.find((l) => locationKey(l).mod === '=' && locationKey(l).pattern === path);
  if (exact) return exact;
  let best = null;
  for (const l of locs) {
    const { mod, pattern } = locationKey(l);
    if ((mod === '' || mod === '^~') && path.startsWith(pattern)) {
      if (!best || pattern.length > locationKey(best).pattern.length) best = l;
    }
  }
  if (best && locationKey(best).mod === '^~') return best;
  for (const l of locs) {
    const { mod, pattern } = locationKey(l);
    if (mod === '~' && new RegExp(pattern).test(path)) return l;
    if (mod === '~*' && new RegExp(pattern, 'i').test(path)) return l;
  }
  return best;
}

// ── map evaluation ───────────────────────────────────────────────────────────
/** Value a top-level `map <source> <$var>` yields for `input` (exact entries, then default). */
export function evalMap(tree, variable, input) {
  const m = topBlocks(tree, 'map').find((n) => n.args[1] === variable);
  if (!m) throw new Error(`no map defines ${variable}`);
  let dflt = '';
  for (const e of m.children) {
    if (e.name === 'default') dflt = e.args[0] ?? '';
    else if (e.name === input) return e.args[0] ?? '';
  }
  return dflt;
}

/** limit_req_zone parsed: { name, key, ratePerSecond }. */
export function limitZones(tree) {
  const zones = {};
  for (const n of tree.filter((x) => x.name === 'limit_req_zone')) {
    const key = n.args[0];
    const zone = n.args.find((a) => a.startsWith('zone='));
    const rate = n.args.find((a) => a.startsWith('rate='));
    if (!zone || !rate) throw new Error(`limit_req_zone not understood: ${n.args.join(' ')}`);
    const m = /^rate=(\d+)r\/([sm])$/.exec(rate);
    if (!m) throw new Error(`rate not understood: ${rate}`);
    const name = zone.slice(5).split(':')[0];
    zones[name] = { name, key, ratePerSecond: m[2] === 's' ? Number(m[1]) : Number(m[1]) / 60 };
  }
  return zones;
}

/** Zones applied by a location, in order: [{ zone, burst, nodelay }]. */
export const limitReqOf = (loc) =>
  directives(loc, 'limit_req').map((args) => ({
    zone: args.find((a) => a.startsWith('zone=')).slice(5),
    burst: Number((args.find((a) => a.startsWith('burst=')) ?? 'burst=0').slice(6)),
    nodelay: args.includes('nodelay'),
  }));

export const proxyHeader = (loc, header) =>
  directives(loc, 'proxy_set_header')
    .filter((a) => a[0].toLowerCase() === header.toLowerCase())
    .map((a) => a[1]);

export const addHeaders = (loc) =>
  Object.fromEntries(directives(loc, 'add_header').map((a) => [a[0].toLowerCase(), a[1]]));

// ── allow / deny evaluation ──────────────────────────────────────────────────
const ipv4ToInt = (ip) => {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) throw new Error(`bad ipv4 ${ip}`);
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
};

function ruleMatches(spec, ip) {
  if (spec === 'all') return true;
  if (spec.includes(':')) return false; // only IPv4 clients are modelled
  const [base, bits = '32'] = spec.split('/');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(base)) return false; // envsubst placeholder: matches nothing
  const n = Number(bits);
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return (ipv4ToInt(base) & mask) === (ipv4ToInt(ip) & mask);
}

/** nginx access module: first matching allow/deny rule wins; no match = allowed. */
export function aclDecision(loc, ip) {
  for (const n of loc.children ?? []) {
    if ((n.name === 'allow' || n.name === 'deny') && ruleMatches(n.args[0], ip)) return n.name;
  }
  return 'allow';
}
