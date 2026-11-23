import { beforeEach, describe, expect, it } from 'vitest'
import { setAllowlistForTesting } from '../mappings/allowlist'
import {
  handleVaultCircuitBreaker,
  handleVaultDeposited,
  handleVaultTradeExecuted,
} from '../mappings/copyVault'
import { handleFeeDistributed, handleTokenListed } from '../mappings/listing'
import { handleSpotDeposit } from '../mappings/spotSettlement'
import { resetStore, rowsOf } from './helpers/typesStub'
import {
  acct,
  le,
  makeContractEvent,
  payload,
  accountBytes,
  spotDepositPayload,
  tokenListedPayload,
  vaultDepositedPayload,
  vaultTradePayload,
} from './helpers/events'

const VAULT = acct(0xc1)
const LISTING = acct(0xc2)
const SPOT = acct(0xc3)
const FOREIGN = acct(0xee)
const USER = acct(0x31)
const LEADER = acct(0x32)
const n = (v: number) => BigInt(v)

const ev = (contract: string, label: string, p: Uint8Array) =>
  makeContractEvent({ contract, label, payload: p })

beforeEach(() => {
  resetStore()
  setAllowlistForTesting(`copyVault=${VAULT};listingManager=${LISTING};spotSettlement=${SPOT}`)
})

describe('copy vault events', () => {
  const deposit = vaultDepositedPayload({ depositor: USER, amount: n(10), shares: n(10), sharePrice: n(1) })
  const trade = vaultTradePayload({ leader: LEADER, pair: 'AAA/BBB', sell: false, amount: n(5), equityAfter: n(100) })

  it('indexes events of an allowlisted vault', async () => {
    await handleVaultDeposited(ev(VAULT, 'CopyVault::Deposited', deposit))
    await handleVaultTradeExecuted(ev(VAULT, 'CopyVault::TradeExecuted', trade))
    expect(rowsOf('VaultEvent').map((r) => r.kind)).toEqual(['DEPOSIT', 'TRADE_EXECUTED'])
    expect(rowsOf('VaultEvent')[1]).toMatchObject({ leader: LEADER, vaultAddress: VAULT })
  })

  it('ignores vault events emitted by a contract that is not an allowlisted vault', async () => {
    await handleVaultDeposited(ev(FOREIGN, 'CopyVault::Deposited', deposit))
    await handleVaultTradeExecuted(ev(FOREIGN, 'CopyVault::TradeExecuted', trade))
    expect(rowsOf('VaultEvent')).toHaveLength(0)
    expect(rowsOf('VaultDailyStat')).toHaveLength(0)
    expect(rowsOf('WalletSummary')).toHaveLength(0)
  })

  it('matches the circuit-breaker event even though its label is hashed (34 bytes)', async () => {
    const breaker = payload(
      0x03, accountBytes(VAULT), le(n(50), 16), le(n(100), 16), le(2500, 4),
    )
    await handleVaultCircuitBreaker(ev(VAULT, 'CopyVault::CircuitBreakerTriggered', breaker))
    await handleVaultCircuitBreaker(ev(FOREIGN, 'CopyVault::CircuitBreakerTriggered', breaker))
    expect(rowsOf('VaultEvent')).toHaveLength(1)
    expect(rowsOf('VaultEvent')[0]).toMatchObject({ kind: 'CIRCUIT_BREAKER', drawdownBps: n(2500) })
  })
})

describe('listing and spot settlement events', () => {
  it('accepts them only from their allowlisted contracts', async () => {
    const listed = tokenListedPayload({
      listingId: n(1), owner: USER, token: acct(0x71), pair: acct(0x72), tier: 1, lockId: n(2),
    })
    await handleTokenListed(ev(LISTING, 'ListingManager::TokenListed', listed))
    await handleTokenListed(ev(FOREIGN, 'ListingManager::TokenListed', listed))
    // the listing manager cannot vouch for the spot settlement role (or vice versa)
    await handleSpotDeposit(ev(LISTING, 'SpotSettlement::DepositNative', spotDepositPayload({ user: USER, amount: n(5) })))
    await handleSpotDeposit(ev(SPOT, 'SpotSettlement::DepositNative', spotDepositPayload({ user: USER, amount: n(5) })))

    expect(rowsOf('ListingEvent')).toHaveLength(1)
    expect(rowsOf('SpotSettlementEvent')).toHaveLength(1)
    expect(rowsOf('SpotSettlementEvent')[0]).toMatchObject({ kind: 'DEPOSIT', account: USER, amount: n(5) })
  })

  it('ignores FeeDistributed from a contract that is not the listing manager', async () => {
    const fees = payload(0x01, le(n(1), 8), le(n(10), 16), le(n(20), 16), le(n(30), 16))
    await handleFeeDistributed(ev(FOREIGN, 'ListingManager::FeeDistributed', fees))
    await handleFeeDistributed(ev(LISTING, 'ListingManager::FeeDistributed', fees))
    expect(rowsOf('ListingEvent')).toHaveLength(1)
  })
})
