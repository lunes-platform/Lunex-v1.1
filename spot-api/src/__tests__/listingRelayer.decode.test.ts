/**
 * Decoding tests for the listing relayer (src/workers/listing-relayer.ts).
 *
 * Fixtures are encoded with the same ink! Abi the relayer decodes with, using
 * the real, versioned ListingManager metadata. No LiquidityLock metadata is
 * versioned in the repo, so its Abi is derived from the ListingManager one by
 * swapping the event list for the LiquidityLock events declared in
 * Lunex/contracts/liquidity_lock/src/lib.rs.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { u8aConcat } from '@polkadot/util';
import { encodeAddress } from '@polkadot/util-crypto';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MANAGER_METADATA = path.join(
  REPO_ROOT,
  'lunes-dex-main/src/abis/ListingManager.json',
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const relayer = require('../workers/listing-relayer');

const U64_MAX_SAFE = '9007199254740991';
const U128_MAX = '340282366920938463463374607431768211455';

const pub = (byte: number): string =>
  '0x' + byte.toString(16).padStart(2, '0').repeat(32);
const ss58 = (byte: number, prefix = 42): string =>
  encodeAddress(pub(byte), prefix);

const MANAGER_ADDR = ss58(0xa1);
const LOCK_ADDR = ss58(0xb2);
const OTHER_ADDR = ss58(0xc3);

// Type ids of the ListingManager metadata registry.
const T_ACCOUNT = 0;
const T_U8 = 2;
const T_U64 = 3;
const T_U128 = 4;

const evArg = (
  label: string,
  type: number,
  displayName: string,
  indexed: boolean,
) => ({ docs: [], indexed, label, type: { displayName: [displayName], type } });

function lockMetadata(): Record<string, unknown> {
  const json = JSON.parse(fs.readFileSync(MANAGER_METADATA, 'utf8'));
  json.spec.events = [
    {
      docs: [],
      label: 'LiquidityLocked',
      args: [
        evArg('lock_id', T_U64, 'LockId', true),
        evArg('owner', T_ACCOUNT, 'AccountId', true),
        evArg('pair_address', T_ACCOUNT, 'AccountId', false),
        evArg('lp_amount', T_U128, 'Balance', false),
        evArg('unlock_timestamp', T_U64, 'Timestamp', false),
        evArg('tier', T_U8, 'u8', false),
      ],
    },
    {
      docs: [],
      label: 'ManagerChanged',
      args: [
        evArg('old_manager', T_ACCOUNT, 'AccountId', false),
        evArg('new_manager', T_ACCOUNT, 'AccountId', false),
        evArg('changed_at', T_U64, 'Timestamp', false),
      ],
    },
    {
      docs: [],
      label: 'LiquidityUnlocked',
      args: [
        evArg('lock_id', T_U64, 'LockId', true),
        evArg('owner', T_ACCOUNT, 'AccountId', true),
        evArg('lp_amount', T_U128, 'Balance', false),
      ],
    },
  ];
  return json;
}

const managerAbi = relayer.buildEventAbi(
  JSON.parse(fs.readFileSync(MANAGER_METADATA, 'utf8')),
  'ListingManager',
  relayer.REQUIRED_MANAGER_EVENTS,
);
const lockAbi = relayer.buildEventAbi(
  lockMetadata(),
  'LiquidityLock',
  relayer.REQUIRED_LOCK_EVENTS,
);

const decoder = {
  manager: { abi: managerAbi, address: MANAGER_ADDR },
  lock: { abi: lockAbi, address: LOCK_ADDR },
};

/** ink! 4 event payload: event index byte followed by every field in order. */
function encodeEvent(
  abi: any,
  label: string,
  values: Record<string, unknown>,
): Uint8Array {
  const event = abi.events.find((e: any) => e.identifier === label);
  if (!event) throw new Error(`fixture: no event ${label}`);
  const fields = event.args.map((a: any) =>
    abi.registry
      .createType(a.type.lookupName || a.type.type, values[a.name])
      .toU8a(),
  );
  return u8aConcat(new Uint8Array([event.index]), ...fields);
}

const record = (address: string, payload: unknown) => ({
  event: { data: [address, payload] },
  topics: [],
});

const tokenListedValues = {
  listingId: 7,
  owner: pub(0x11),
  tokenAddress: pub(0x22),
  pairAddress: pub(0x33),
  tier: 2,
  lockId: 41,
  listedAt: '1731500000123',
};
const lockedValues = {
  lockId: 41,
  owner: pub(0x11),
  pairAddress: pub(0x33),
  lpAmount: U128_MAX,
  unlockTimestamp: '1763036000123',
  tier: 2,
};
const unlockedValues = {
  lockId: 41,
  owner: pub(0x11),
  lpAmount: '123456789012345678901234567890',
};

describe('listing-relayer event decoding', () => {
  it('is importable without starting the relayer', () => {
    expect(typeof relayer.decodeListingEvent).toBe('function');
  });

  it('decodes a TokenListed event into named fields', () => {
    const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
    const result = relayer.decodeListingEvent(
      decoder,
      record(MANAGER_ADDR, bytes),
    );
    expect(result).toEqual({
      ok: true,
      value: {
        kind: 'TokenListed',
        event: {
          listingId: 7,
          owner: ss58(0x11),
          tokenAddress: ss58(0x22),
          pairAddress: ss58(0x33),
          tier: 2,
          lockId: 41,
          listedAt: '1731500000123',
        },
      },
    });
  });

  it('decodes LiquidityLocked with the exact u128 amount', () => {
    const bytes = encodeEvent(lockAbi, 'LiquidityLocked', lockedValues);
    const result = relayer.decodeListingEvent(decoder, record(LOCK_ADDR, bytes));
    expect(result).toEqual({
      ok: true,
      value: {
        kind: 'LiquidityLocked',
        event: {
          lockId: 41,
          owner: ss58(0x11),
          pairAddress: ss58(0x33),
          lpAmount: U128_MAX,
          unlockTimestamp: '1763036000123',
          tier: 2,
        },
      },
    });
  });

  it('decodes LiquidityUnlocked', () => {
    const bytes = encodeEvent(lockAbi, 'LiquidityUnlocked', unlockedValues);
    const result = relayer.decodeListingEvent(decoder, record(LOCK_ADDR, bytes));
    expect(result).toEqual({
      ok: true,
      value: {
        kind: 'LiquidityUnlocked',
        event: {
          lockId: 41,
          owner: ss58(0x11),
          lpAmount: '123456789012345678901234567890',
        },
      },
    });
  });

  it('matches the configured contract regardless of the SS58 prefix', () => {
    const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
    const result = relayer.decodeListingEvent(
      decoder,
      record(ss58(0xa1, 57), bytes),
    );
    expect(result.ok).toBe(true);
    expect(result.value.kind).toBe('TokenListed');
  });

  it('reports other events of a configured contract as ignored', () => {
    const bytes = encodeEvent(lockAbi, 'ManagerChanged', {
      oldManager: pub(0x01),
      newManager: pub(0x02),
      changedAt: '5',
    });
    const result = relayer.decodeListingEvent(decoder, record(LOCK_ADDR, bytes));
    expect(result).toEqual({
      ok: true,
      value: { kind: 'Ignored', name: 'ManagerChanged' },
    });
  });

  describe('rejects events that must never become a payload', () => {
    it('an event from a contract other than the configured ones', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
      const result = relayer.decodeListingEvent(
        decoder,
        record(OTHER_ADDR, bytes),
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/unconfigured contract/);
    });

    it('manager event bytes presented as emitted by the lock contract', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
      const result = relayer.decodeListingEvent(
        decoder,
        record(LOCK_ADDR, bytes),
      );
      expect(result.ok).toBe(false);
    });

    it('a truncated payload (the Abi would zero-pad it)', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
      const result = relayer.decodeListingEvent(
        decoder,
        record(MANAGER_ADDR, bytes.subarray(0, bytes.length - 5)),
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/expected/);
    });

    it('a payload with trailing bytes', () => {
      const bytes = encodeEvent(lockAbi, 'LiquidityLocked', lockedValues);
      const result = relayer.decodeListingEvent(
        decoder,
        record(LOCK_ADDR, u8aConcat(bytes, new Uint8Array([0]))),
      );
      expect(result.ok).toBe(false);
    });

    it('an unknown event index', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
      const mutated = Uint8Array.from(bytes);
      mutated[0] = 200;
      const result = relayer.decodeListingEvent(
        decoder,
        record(MANAGER_ADDR, mutated),
      );
      expect(result.ok).toBe(false);
    });

    it('an empty payload', () => {
      const result = relayer.decodeListingEvent(
        decoder,
        record(MANAGER_ADDR, new Uint8Array(0)),
      );
      expect(result.ok).toBe(false);
    });

    it('a hex string payload, as toJSON() on Bytes used to produce', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', tokenListedValues);
      const hex = '0x' + Buffer.from(bytes).toString('hex');
      const result = relayer.decodeListingEvent(
        decoder,
        record(MANAGER_ADDR, hex),
      );
      expect(result.ok).toBe(false);
    });

    it('an id beyond the safe integer range', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', {
        ...tokenListedValues,
        lockId: '9007199254740993',
      });
      const result = relayer.decodeListingEvent(
        decoder,
        record(MANAGER_ADDR, bytes),
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/safe integer/);
    });

    it('accepts the largest safe id', () => {
      const bytes = encodeEvent(managerAbi, 'TokenListed', {
        ...tokenListedValues,
        lockId: U64_MAX_SAFE,
      });
      const result = relayer.decodeListingEvent(
        decoder,
        record(MANAGER_ADDR, bytes),
      );
      expect(result.ok).toBe(true);
      expect(result.value.event.lockId).toBe(Number(U64_MAX_SAFE));
    });
  });
});

describe('listing-relayer metadata loading (fail closed)', () => {
  it('refuses an empty metadata path with a clear error', () => {
    expect(() =>
      relayer.readMetadataFile('', 'LIQUIDITY_LOCK_METADATA_PATH'),
    ).toThrow(/LIQUIDITY_LOCK_METADATA_PATH metadata path is not set/);
  });

  it('refuses a missing metadata file', () => {
    expect(() =>
      relayer.readMetadataFile('/nonexistent/lock.json', 'LiquidityLock'),
    ).toThrow(/metadata file not found/);
  });

  it('refuses a metadata file that is not JSON', () => {
    const file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'relayer-meta-')),
      'bad.json',
    );
    fs.writeFileSync(file, 'not json');
    expect(() => relayer.readMetadataFile(file, 'LiquidityLock')).toThrow(
      /not valid JSON/,
    );
  });

  it('refuses metadata that lacks the required events', () => {
    // The ListingManager metadata is not a LiquidityLock metadata.
    expect(() =>
      relayer.buildEventAbi(
        JSON.parse(fs.readFileSync(MANAGER_METADATA, 'utf8')),
        'LiquidityLock',
        relayer.REQUIRED_LOCK_EVENTS,
      ),
    ).toThrow(/does not declare the events: LiquidityLocked, LiquidityUnlocked/);
  });
});
