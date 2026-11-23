/**
 * The asymmetric pair bundle check at boot runs against the configuration
 * that config.ts builds from the environment: the section exists, follows
 * ASYMMETRIC_CONTRACT_BUNDLE_PATH, and production refuses to start when the
 * bundle is missing or outside the permitted directory.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { collectProductionConfigErrors } from '../utils/productionGuards';

const ENV_VAR = 'ASYMMETRIC_CONTRACT_BUNDLE_PATH';

type AppConfig = typeof import('../config').config;

function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const saved = { ...process.env };
  let loaded!: AppConfig;
  try {
    Object.assign(process.env, { NODE_ENV: 'production' });
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loaded = require('../config').config;
    });
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
  return loaded;
}

function bundleErrors(config: AppConfig): string[] {
  return collectProductionConfigErrors(config).filter((e) =>
    e.includes(ENV_VAR),
  );
}

describe('asymmetric bundle boot guard wired through config.ts', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asym-boot-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('exposes the asymmetric section with the routes mounted', () => {
    const config = loadConfig({ [ENV_VAR]: undefined });
    expect(config.asymmetric.enabled).toBe(true);
    expect(config.asymmetric.bundlePath).toMatch(
      /abis[\\/]AsymmetricPair\.contract$/,
    );
  });

  it('reports an error when the bundle file is missing', () => {
    const missing = path.join(dir, 'AsymmetricPair.contract');
    const config = loadConfig({ [ENV_VAR]: missing });
    const errors = bundleErrors({
      ...config,
      asymmetric: { ...config.asymmetric, allowedDir: dir },
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('reports an error when the bundle is outside the permitted directory', () => {
    const file = path.join(dir, 'AsymmetricPair.contract');
    fs.writeFileSync(file, JSON.stringify({ source: {}, spec: {} }));
    const config = loadConfig({ [ENV_VAR]: file });
    // default allowedDir is spot-api/abis, not the temp dir
    expect(bundleErrors(config).length).toBeGreaterThan(0);
  });

  it('reports no bundle error when the file is inside the permitted directory', () => {
    const file = path.join(dir, 'AsymmetricPair.contract');
    fs.writeFileSync(
      file,
      JSON.stringify({
        source: { hash: `0x${'ab'.repeat(32)}`, wasm: '0x0061736d01000000' },
        contract: { name: 'asymmetric_pair' },
        spec: { messages: [], events: [] },
      }),
    );
    const config = loadConfig({ [ENV_VAR]: file });
    expect(
      bundleErrors({
        ...config,
        asymmetric: { ...config.asymmetric, allowedDir: dir },
      }),
    ).toEqual([]);
  });
});
