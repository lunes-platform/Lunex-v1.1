/**
 * Contract metadata resolver: one place that maps a contract name to its
 * ink! metadata file under spot-api/abis, with the documented env overrides.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CONTRACT_METADATA,
  CONTRACT_METADATA_DIR,
  ContractMetadataError,
  SPOT_API_ROOT,
  contractMetadataPath,
  readContractMetadata,
  readContractMetadataAsync,
  type ContractName,
} from '../utils/contractMetadata';

const SPOT_API_DIR = path.resolve(__dirname, '..', '..');
const NAMES = Object.keys(CONTRACT_METADATA) as ContractName[];

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lunex-metadata-'));
}

describe('contract metadata resolver', () => {
  it('resolves the package root and the abis directory of spot-api', () => {
    expect(SPOT_API_ROOT).toBe(SPOT_API_DIR);
    expect(CONTRACT_METADATA_DIR).toBe(path.join(SPOT_API_DIR, 'abis'));
  });

  it('maps every contract name to <spot-api>/abis/<Name>.json by default', () => {
    for (const name of NAMES) {
      expect(contractMetadataPath(name, {})).toBe(
        path.join(SPOT_API_DIR, 'abis', `${name}.json`),
      );
    }
  });

  it('covers every contract metadata file the services and the relayer load', () => {
    expect(NAMES.sort()).toEqual(
      [
        'AsymmetricPair',
        'CopyVault',
        'Factory',
        'LiquidityLock',
        'ListingManager',
        'Pair',
        'Router',
        'Staking',
        'WNative',
      ].sort(),
    );
  });

  it('keeps the existing env overrides', () => {
    const overrides: Array<[ContractName, string]> = [
      ['ListingManager', 'LISTING_MANAGER_METADATA_PATH'],
      ['LiquidityLock', 'LIQUIDITY_LOCK_METADATA_PATH'],
      ['Factory', 'FACTORY_CONTRACT_METADATA_PATH'],
      ['Staking', 'STAKING_CONTRACT_METADATA_PATH'],
    ];
    for (const [name, envVar] of overrides) {
      expect(CONTRACT_METADATA[name].envVar).toBe(envVar);
      expect(
        contractMetadataPath(name, { [envVar]: '/etc/lunex/custom.json' }),
      ).toBe('/etc/lunex/custom.json');
      // A relative override keeps its meaning: relative to the working directory.
      expect(contractMetadataPath(name, { [envVar]: './abis/x.json' })).toBe(
        path.resolve('./abis/x.json'),
      );
    }
  });

  it('ignores a blank override and env vars that belong to other contracts', () => {
    expect(
      contractMetadataPath('ListingManager', {
        LISTING_MANAGER_METADATA_PATH: '   ',
      }),
    ).toBe(path.join(SPOT_API_DIR, 'abis', 'ListingManager.json'));
    expect(
      contractMetadataPath('Router', {
        LISTING_MANAGER_METADATA_PATH: '/elsewhere.json',
      }),
    ).toBe(path.join(SPOT_API_DIR, 'abis', 'Router.json'));
  });

  it('is the only metadata source: no spot-api code reads the frontend tree', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) {
          const code = fs
            .readFileSync(full, 'utf8')
            .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
          if (code.includes('lunes-dex-main')) {
            offenders.push(path.relative(SPOT_API_DIR, full));
          }
        }
      }
    };
    walk(path.join(SPOT_API_DIR, 'src'));
    expect(offenders).toEqual([]);
  });

  describe('reading', () => {
    it('returns the parsed metadata object', async () => {
      const dir = tempDir();
      const file = path.join(dir, 'lm.json');
      fs.writeFileSync(file, JSON.stringify({ source: { hash: '0x01' } }));
      const env = { LISTING_MANAGER_METADATA_PATH: file };
      expect(readContractMetadata('ListingManager', env)).toEqual({
        source: { hash: '0x01' },
      });
      await expect(
        readContractMetadataAsync('ListingManager', env),
      ).resolves.toEqual({ source: { hash: '0x01' } });
    });

    it('names the contract, the missing file and the override variable', async () => {
      const missing = path.join(tempDir(), 'absent.json');
      const env = { LIQUIDITY_LOCK_METADATA_PATH: missing };
      let error: unknown;
      try {
        readContractMetadata('LiquidityLock', env);
      } catch (e: unknown) {
        error = e;
      }
      expect(error).toBeInstanceOf(ContractMetadataError);
      const message = (error as Error).message;
      expect(message).toContain('LiquidityLock');
      expect(message).toContain(missing);
      expect(message).toContain('LIQUIDITY_LOCK_METADATA_PATH');
      expect(message).toContain('LiquidityLock.json');
      expect((error as ContractMetadataError).contract).toBe('LiquidityLock');
      expect((error as ContractMetadataError).filePath).toBe(missing);

      await expect(
        readContractMetadataAsync('LiquidityLock', env),
      ).rejects.toThrow(missing);
    });

    it('refuses a file that is not JSON', async () => {
      const file = path.join(tempDir(), 'bad.json');
      fs.writeFileSync(file, 'not json');
      const env = { STAKING_CONTRACT_METADATA_PATH: file };
      expect(() => readContractMetadata('Staking', env)).toThrow(
        /Staking contract metadata .* is not valid JSON/,
      );
      await expect(readContractMetadataAsync('Staking', env)).rejects.toThrow(
        /is not valid JSON/,
      );
    });

    it('refuses JSON that is not an object', () => {
      const file = path.join(tempDir(), 'array.json');
      fs.writeFileSync(file, '[1,2,3]');
      expect(() =>
        readContractMetadata('Factory', {
          FACTORY_CONTRACT_METADATA_PATH: file,
        }),
      ).toThrow(/is not a JSON object/);
    });
  });
});
