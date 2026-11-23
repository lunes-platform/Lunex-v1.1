// Runs entrypoint.sh against a scratch project directory (LUNEX_APP_DIR) to
// check how the emitter allowlist is validated and rendered.
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { allowlistIsEmpty, parseAllowlistSpec } from '../mappings/allowlist'
import { ALICE_HEX, ALICE_SS58, BOB_HEX, acct } from './helpers/events'

const ROOT = path.resolve(__dirname, '../..')
const TOKEN = '__LUNEX_ALLOWLIST_SPEC__'

let appDir: string

function setupApp(bundle: string): void {
  appDir = mkdtempSync(path.join(tmpdir(), 'lunex-entrypoint-'))
  mkdirSync(path.join(appDir, 'dist'))
  copyFileSync(path.join(ROOT, 'project.template.yaml'), path.join(appDir, 'project.template.yaml'))
  writeFileSync(path.join(appDir, 'dist/index.js'), bundle)
}

function run(env: Record<string, string>) {
  return spawnSync('sh', [path.join(ROOT, 'entrypoint.sh'), 'echo', 'started'], {
    env: {
      PATH: process.env.PATH ?? '',
      LUNEX_APP_DIR: appDir,
      LUNES_CHAIN_ID: '0xabc',
      LUNES_WS_URL: 'ws://localhost:9944',
      ...env,
    },
    encoding: 'utf8',
  })
}

const renderedBundle = () => path.join(appDir, 'dist/index.rendered.js')

beforeEach(() => setupApp(`var spec = '${TOKEN}';\nmodule.exports = spec;\n`))

describe('entrypoint.sh allowlist rendering', () => {
  it('renders the configured addresses into a copy of the bundle and starts the node', () => {
    const result = run({
      LUNEX_ALLOW_FACTORY: ALICE_SS58,
      LUNEX_ALLOW_ROUTER: ` ${BOB_HEX} , ${acct(7)} `,
      LUNEX_ALLOW_COPY_VAULTS: `${acct(8)},${acct(9)}`,
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('started')

    const rendered = readFileSync(renderedBundle(), 'utf8')
    expect(rendered).not.toContain(TOKEN)
    const spec = /var spec = '([^']*)'/.exec(rendered)![1]
    const config = parseAllowlistSpec(spec)
    expect([...config.factory]).toEqual([ALICE_HEX])
    expect([...config.router].sort()).toEqual([BOB_HEX, acct(7)].sort())
    expect(config.copyVault.size).toBe(2)
    expect(config.staking.size).toBe(0)

    // the original bundle keeps the placeholder so a restart renders again
    expect(readFileSync(path.join(appDir, 'dist/index.js'), 'utf8')).toContain(TOKEN)
    expect(run({ LUNEX_ALLOW_FACTORY: ALICE_HEX }).status).toBe(0)
  })

  it('points the rendered project at the rendered bundle', () => {
    const result = run({ LUNEX_ALLOW_FACTORY: ALICE_HEX })
    expect(result.status).toBe(0)
    const project = readFileSync(path.join(appDir, 'project.yaml'), 'utf8')
    expect(project).toContain('file: ./dist/index.rendered.js')
    expect(project).not.toContain('__LUNES_')
  })

  it('fails loudly, rendering nothing, when the allowlist is empty', () => {
    const result = run({})
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/FATAL: the emitter allowlist is empty/)
    expect(result.stdout).not.toContain('started')
    expect(existsSync(renderedBundle())).toBe(false)
    expect(existsSync(path.join(appDir, 'project.yaml'))).toBe(false)
  })

  it('treats blank values as empty', () => {
    const result = run({ LUNEX_ALLOW_ROUTER: ' , ,', LUNEX_ALLOW_FACTORY: '' })
    expect(result.status).not.toBe(0)
    expect(existsSync(renderedBundle())).toBe(false)
  })

  it('refuses an address that is neither a hex public key nor an SS58 address', () => {
    for (const bad of ['0x1234', 'router; rm -rf /', `${ALICE_SS58}!`, '../etc/passwd']) {
      const result = run({ LUNEX_ALLOW_ROUTER: bad })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/LUNEX_ALLOW_ROUTER contains an entry/)
      expect(existsSync(renderedBundle())).toBe(false)
    }
  })

  it('refuses a bundle without the allowlist placeholder (stale build)', () => {
    setupApp('module.exports = 1;\n')
    const result = run({ LUNEX_ALLOW_FACTORY: ALICE_HEX })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/no allowlist placeholder/)
  })

  it('refuses to start without a built bundle', () => {
    setupApp('x')
    rmSync(path.join(appDir, 'dist/index.js'))
    const result = run({ LUNEX_ALLOW_FACTORY: ALICE_HEX })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/not found/)
  })

  it('warns when a router is configured without a factory', () => {
    const result = run({ LUNEX_ALLOW_ROUTER: ALICE_HEX })
    expect(result.status).toBe(0)
    expect(result.stderr).toMatch(/LUNEX_ALLOW_FACTORY is empty/)
  })

  it('warns when a factory is configured without a router (routed hops would look like direct swaps)', () => {
    const result = run({ LUNEX_ALLOW_FACTORY: ALICE_HEX })
    expect(result.status).toBe(0)
    expect(result.stderr).toMatch(/routed swaps will be counted as direct swaps/)
  })

  it('does not print the router warning when both are configured', () => {
    const result = run({ LUNEX_ALLOW_FACTORY: ALICE_HEX, LUNEX_ALLOW_ROUTER: BOB_HEX })
    expect(result.status).toBe(0)
    expect(result.stderr).not.toMatch(/routed swaps will be counted/)
  })
})

describe('allowlist placeholder contract with the source', () => {
  it('appears exactly once in allowlist.ts, and the unrendered value is an empty allowlist', () => {
    const source = readFileSync(path.join(ROOT, 'src/mappings/allowlist.ts'), 'utf8')
    expect(source.split(TOKEN).length - 1).toBe(1)
    expect(allowlistIsEmpty(parseAllowlistSpec(TOKEN))).toBe(true)
  })
})
