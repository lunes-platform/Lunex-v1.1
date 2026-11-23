// In-memory stand-in for the entity classes that `subql codegen` generates
// into src/types. vitest.config.ts resolves the mappings' `../types` import to
// this file so handler tests run without codegen and without a database.

type Row = Record<string, unknown>

export interface StubEntity {
  [key: string]: unknown
  save(): Promise<void>
}

export interface StubEntityClass {
  new (props: Row): StubEntity
  create(props: Row): StubEntity
  get(id: string): Promise<StubEntity | undefined>
  getByFields(
    filter: Array<[string, string, unknown]>,
    options?: { limit?: number },
  ): Promise<StubEntity[]>
}

const tables = new Map<string, Map<string, Row>>()

export function resetStore(): void {
  tables.clear()
}

/** Snapshot of every saved row of an entity, in insertion order. */
export function rowsOf(entity: string): Row[] {
  return [...(tables.get(entity)?.values() ?? [])]
}

export function rowOf(entity: string, id: string): Row | undefined {
  return tables.get(entity)?.get(id)
}

function table(name: string): Map<string, Row> {
  let t = tables.get(name)
  if (!t) {
    t = new Map()
    tables.set(name, t)
  }
  return t
}

function makeEntity(name: string): StubEntityClass {
  class Entity implements StubEntity {
    [key: string]: unknown
    constructor(props: Row) {
      Object.assign(this, props)
    }
    static create(props: Row): StubEntity {
      return new Entity(props)
    }
    static async get(id: string): Promise<StubEntity | undefined> {
      const row = table(name).get(id)
      return row ? new Entity({ ...row }) : undefined
    }
    static async getByFields(
      filter: Array<[string, string, unknown]>,
      options?: { limit?: number },
    ): Promise<StubEntity[]> {
      const hits = [...table(name).values()].filter((row) =>
        filter.every(([field, op, value]) => {
          if (op === '=') return row[field] === value
          if (op === 'in') return (value as unknown[]).includes(row[field])
          throw new Error(`unsupported operator ${op}`)
        }),
      )
      return hits.slice(0, options?.limit ?? 100).map((row) => new Entity({ ...row }))
    }
    async save(): Promise<void> {
      table(name).set(String(this.id), { ...(this as Row) })
    }
  }
  return Entity
}

export const SwapEvent = makeEntity('SwapEvent')
export const LiquidityEvent = makeEntity('LiquidityEvent')
export const VaultEvent = makeEntity('VaultEvent')
export const TradeEvent = makeEntity('TradeEvent')
export const WalletSummary = makeEntity('WalletSummary')
export const PairStats = makeEntity('PairStats')
export const DailyProtocolStats = makeEntity('DailyProtocolStats')
export const VaultDailyStat = makeEntity('VaultDailyStat')
export const ListingEvent = makeEntity('ListingEvent')
export const SpotSettlementEvent = makeEntity('SpotSettlementEvent')
export const StakingEvent = makeEntity('StakingEvent')
export const Pair = makeEntity('Pair')
export const WalletTokenStats = makeEntity('WalletTokenStats')
export const DailyTokenStats = makeEntity('DailyTokenStats')
export const GovernanceEvent = makeEntity('GovernanceEvent')
export const StakingRewardsEvent = makeEntity('StakingRewardsEvent')
