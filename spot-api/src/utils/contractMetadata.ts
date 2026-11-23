import * as fs from 'fs';
import * as path from 'path';

/**
 * Single source of the ink! contract metadata files read by spot-api code
 * (services and workers). Every file lives in `<spot-api>/abis`, which is
 * part of the API image (`/app/abis`), and a few contracts keep their
 * documented env override.
 *
 * The files are produced by the contract build and copied here by
 * `scripts/sync-contract-metadata.mjs`; see docs/runbooks/listing-relayer.md.
 */

/** spot-api package root: src/utils → spot-api, dist/utils → /app. */
export const SPOT_API_ROOT = path.resolve(__dirname, '..', '..');
export const CONTRACT_METADATA_DIR = path.join(SPOT_API_ROOT, 'abis');

export type ContractName =
  | 'AsymmetricPair'
  | 'CopyVault'
  | 'Factory'
  | 'LiquidityLock'
  | 'ListingManager'
  | 'Pair'
  | 'Router'
  | 'Staking'
  | 'WNative';

type ContractMetadataEntry = {
  /** File name under CONTRACT_METADATA_DIR. */
  file: string;
  /** Env variable that replaces the default path when set. */
  envVar?: string;
};

export const CONTRACT_METADATA: Readonly<
  Record<ContractName, ContractMetadataEntry>
> = {
  AsymmetricPair: { file: 'AsymmetricPair.json' },
  CopyVault: { file: 'CopyVault.json' },
  Factory: { file: 'Factory.json', envVar: 'FACTORY_CONTRACT_METADATA_PATH' },
  LiquidityLock: {
    file: 'LiquidityLock.json',
    envVar: 'LIQUIDITY_LOCK_METADATA_PATH',
  },
  ListingManager: {
    file: 'ListingManager.json',
    envVar: 'LISTING_MANAGER_METADATA_PATH',
  },
  Pair: { file: 'Pair.json' },
  Router: { file: 'Router.json' },
  Staking: { file: 'Staking.json', envVar: 'STAKING_CONTRACT_METADATA_PATH' },
  WNative: { file: 'WNative.json' },
};

type Env = Record<string, string | undefined>;

export class ContractMetadataError extends Error {
  constructor(
    readonly contract: ContractName,
    readonly filePath: string,
    message: string,
  ) {
    super(message);
    this.name = 'ContractMetadataError';
  }
}

/**
 * Absolute path of the metadata file of `name`: the env override when set
 * (relative overrides resolve against the working directory, as before),
 * otherwise `<spot-api>/abis/<Name>.json`.
 */
export function contractMetadataPath(
  name: ContractName,
  env: Env = process.env,
): string {
  const entry = CONTRACT_METADATA[name];
  const override = entry.envVar ? (env[entry.envVar] ?? '').trim() : '';
  return override
    ? path.resolve(override)
    : path.join(CONTRACT_METADATA_DIR, entry.file);
}

function expectedLocation(name: ContractName): string {
  const entry = CONTRACT_METADATA[name];
  const fallback = `spot-api/abis/${entry.file}`;
  return entry.envVar
    ? `${fallback} or the file named by ${entry.envVar}`
    : fallback;
}

function parseMetadata(
  name: ContractName,
  filePath: string,
  content: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new ContractMetadataError(
      name,
      filePath,
      `${name} contract metadata ${filePath} is not valid JSON`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ContractMetadataError(
      name,
      filePath,
      `${name} contract metadata ${filePath} is not a JSON object`,
    );
  }
  return parsed as Record<string, unknown>;
}

function missingFile(name: ContractName, filePath: string) {
  return new ContractMetadataError(
    name,
    filePath,
    `${name} contract metadata not found at ${filePath} (expected ${expectedLocation(name)})`,
  );
}

/** Reads and parses the metadata of `name`; throws ContractMetadataError. */
export function readContractMetadata(
  name: ContractName,
  env: Env = process.env,
): Record<string, unknown> {
  const filePath = contractMetadataPath(name, env);
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw missingFile(name, filePath);
  }
  return parseMetadata(name, filePath, content);
}

/** Async variant of readContractMetadata. */
export async function readContractMetadataAsync(
  name: ContractName,
  env: Env = process.env,
): Promise<Record<string, unknown>> {
  const filePath = contractMetadataPath(name, env);
  let content: string;
  try {
    content = await fs.promises.readFile(filePath, 'utf8');
  } catch {
    throw missingFile(name, filePath);
  }
  return parseMetadata(name, filePath, content);
}

// ─── Asymmetric pair bundle (.contract: wasm + metadata) ─────────────────

/**
 * The public `/contract-bundle` route hands this file to the client that
 * instantiates the asymmetric pair, so it needs the wasm and not only the
 * metadata. It ships in the API image next to the metadata files and is
 * copied there by `scripts/sync-contract-metadata.mjs`.
 */
export const ASYMMETRIC_BUNDLE_FILE = 'AsymmetricPair.contract';
export const ASYMMETRIC_BUNDLE_ENV_VAR = 'ASYMMETRIC_CONTRACT_BUNDLE_PATH';

/**
 * Absolute path of the asymmetric pair bundle: the env override when set,
 * otherwise `<spot-api>/abis/AsymmetricPair.contract`.
 */
export function asymmetricBundlePath(env: Env = process.env): string {
  const override = (env[ASYMMETRIC_BUNDLE_ENV_VAR] ?? '').trim();
  return override
    ? path.resolve(override)
    : path.join(CONTRACT_METADATA_DIR, ASYMMETRIC_BUNDLE_FILE);
}

const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})+$/;

function isBundleShape(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const source = (value as Record<string, any>).source;
  return (
    !!source &&
    typeof source === 'object' &&
    /^0x[0-9a-fA-F]{64}$/.test(source.hash ?? '') &&
    typeof source.wasm === 'string' &&
    HEX_BYTES.test(source.wasm)
  );
}

function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Why the bundle at `filePath` cannot be served, or null when it can: the
 * file must exist, resolve (symlinks included) inside `allowedDir`, be a
 * readable regular file and hold a bundle with `source.hash` and wasm.
 * Messages name the env variable and never carry the path.
 */
export function asymmetricBundleProblem(
  filePath: string,
  allowedDir: string = CONTRACT_METADATA_DIR,
): string | null {
  const name = ASYMMETRIC_BUNDLE_ENV_VAR;
  let real: string;
  let realDir: string;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    return `${name}: asymmetric pair bundle not found (expected spot-api/abis/${ASYMMETRIC_BUNDLE_FILE} or the file named by ${name})`;
  }
  try {
    realDir = fs.realpathSync(allowedDir);
  } catch {
    return `${name}: allowed bundle directory is not available`;
  }
  if (!isInside(realDir, real)) {
    return `${name} points outside the allowed bundle directory (spot-api/abis)`;
  }
  try {
    if (!fs.statSync(real).isFile()) {
      return `${name} does not point to a regular file`;
    }
    fs.accessSync(real, fs.constants.R_OK);
  } catch {
    return `${name}: asymmetric pair bundle is not readable`;
  }
  let content: string;
  try {
    content = fs.readFileSync(real, 'utf8');
  } catch {
    return `${name}: asymmetric pair bundle is not readable`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = null;
  }
  if (!isBundleShape(parsed)) {
    return `${name}: file is not a valid contract bundle (JSON with source.hash and source.wasm)`;
  }
  return null;
}

export class AsymmetricBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AsymmetricBundleError';
  }
}

/**
 * Reads and parses the asymmetric pair bundle. Throws
 * AsymmetricBundleError (message without the server path) when the file is
 * missing or not a bundle. When NODE_ENV is production the file must also
 * resolve inside `allowedDir`, whatever the boot guard was given; outside
 * production the restriction is skipped so local builds can be pointed at.
 */
export function readAsymmetricBundle(
  env: Env = process.env,
  allowedDir: string = CONTRACT_METADATA_DIR,
): Record<string, unknown> {
  const filePath = asymmetricBundlePath(env);
  if (env.NODE_ENV === 'production') {
    const problem = asymmetricBundleProblem(filePath, allowedDir);
    if (problem) throw new AsymmetricBundleError(problem);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    throw new AsymmetricBundleError(
      missing
        ? `${ASYMMETRIC_BUNDLE_ENV_VAR}: asymmetric pair bundle not found`
        : `${ASYMMETRIC_BUNDLE_ENV_VAR}: asymmetric pair bundle is unreadable or not valid JSON`,
    );
  }
  if (!isBundleShape(parsed)) {
    throw new AsymmetricBundleError(
      `${ASYMMETRIC_BUNDLE_ENV_VAR}: file is not a valid contract bundle`,
    );
  }
  return parsed as Record<string, unknown>;
}
