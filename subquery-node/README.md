# Lunex SubQuery Indexer

Indexador blockchain da Lunex DEX baseado em [SubQuery](https://subquery.network/), equivalente ao The Graph para Substrate/Polkadot.

## Arquitetura

```
Lunes Blockchain (Substrate + ink! contracts)
        ↓
subquery-node  (indexa eventos on-chain → PostgreSQL)
        ↓
subquery-query (expõe GraphQL API sobre os dados indexados)
        ↓
spot-api/src/services/subqueryClient.ts
        ↓
socialIndexerService.ts → socialAnalyticsService.ts
        ↓
LeaderAnalyticsSnapshot (ROI, Sharpe, MaxDD, WinRate)
        ↓
/api/v1/social/* → Frontend /social
```

## O que é indexado

| Evento | Contrato | Dados salvos |
|--------|----------|-------------|
| `Swap` | Router | trader, par, amountIn/Out, timestamp |
| `LiquidityAdded` | Router | provider, par, amounts, LP tokens |
| `LiquidityRemoved` | Router | provider, par, amounts |
| `Deposited` | CopyVault | depositor, leader, amount, shares, sharePrice |
| `Withdrawn` | CopyVault | depositor, leader, amountOut, performanceFee |
| `TradeExecuted` | CopyVault | leader, par, amount, equityAfter |
| `CircuitBreakerTriggered` | CopyVault | vault, drawdownBps, equity |
| eventos genéricos | Substrate pallets | swap, trade, liquidity events via pallets |

## Allowlist de emissores

O indexador aceita eventos de contrato **somente** de endereços conhecidos. Todo handler exige, além do rótulo do evento (ink! topic), que o contrato emissor esteja autorizado para o papel do handler:

| Papel | Origem do endereço |
|-------|--------------------|
| `factory`, `router`, `staking`, `spotSettlement`, `listingManager`, `liquidityLock`, `copyVault` | configuração (variáveis abaixo) |
| pares (`PairContract::Swap`) | aprendidos **somente** por `FactoryContract::PairCreated` emitido pela factory autorizada (entidade `Pair`) |

Falha fechada: um papel sem endereço configurado não aceita nenhum evento. Eventos rejeitados são registrados em nível `debug` e contados apenas em memória no processo do sandbox (`rejectionStats()`, por papel e rótulo); o contador não é exposto por nenhuma API nem métrica.

### Rótulos (topic 0) dos eventos ink!

O indexador identifica o evento pelo topic 0, comparado como valor exato de 32 bytes. No ink! 4.x o topic de assinatura é construído a partir da codificação SCALE de um prefixo vazio seguido do rótulo `Contrato::Evento`, ou seja, `0x00 || rótulo`:

- rótulo de até 31 caracteres: topic = `0x00 || rótulo`, completado com zeros à direita até 32 bytes;
- rótulo de 32 caracteres ou mais: topic = BLAKE2b-256 de `0x00 || rótulo`.

Isso vale, por exemplo, para `StakingContract::ProposalCreated` (32), `RouterContract::LiquidityRemoved` (32) e `CopyVault::CircuitBreakerTriggered` (34). Os testes usam topics calculados de forma independente (`@polkadot/util-crypto`) e vetores fixos, incluindo os casos de 31, 32 e 33 caracteres. A regra foi derivada do código-fonte do ink 4.3.0 / parity-scale-codec e ainda **não foi confirmada contra um evento capturado em um nó real**: antes da mainnet, capturar o topic 0 de um `Staked`, um `Voted` e um `ProposalExecuted` (devnet) e compará-los com estes valores.

### Configuração

`entrypoint.sh` lê as variáveis abaixo (listas separadas por vírgula; cada item é uma chave pública `0x…` de 32 bytes ou um endereço SS58) e grava a allowlist em `dist/index.rendered.js`, uma cópia do bundle compilado (`dist/index.js`). O `project.yaml` gerado aponta para essa cópia, porque os mappings rodam num sandbox sem `process.env`.

| Variável | Papel |
|----------|-------|
| `LUNEX_ALLOW_FACTORY` | factory de pares |
| `LUNEX_ALLOW_ROUTER` | router |
| `LUNEX_ALLOW_STAKING` | staking / governança |
| `LUNEX_ALLOW_SPOT_SETTLEMENT` | spot settlement |
| `LUNEX_ALLOW_LISTING_MANAGER` | listing manager |
| `LUNEX_ALLOW_LIQUIDITY_LOCK` | liquidity lock |
| `LUNEX_ALLOW_COPY_VAULTS` | copy vaults (um item por vault) |

- Com todas vazias, o entrypoint **falha na partida** (`FATAL: the emitter allowlist is empty`) em vez de indexar algo.
- Um item que não seja endereço válido também falha a partida. Papéis vazios geram um aviso.
- Configuração parcial gera avisos: router sem factory (nenhum par será registrado) e factory sem router (cada salto de um swap roteado seria contado como swap direto, com o router como trader).
- O checksum SS58 dos endereços configurados não é verificado (apenas conjunto de caracteres e tamanho): um erro de digitação gera um papel que não aceita nada.
- Copy vaults são implantados por líder e entram na allowlist apenas por `LUNEX_ALLOW_COPY_VAULTS`: um vault novo só é indexado após alterar a configuração e reiniciar (eventos anteriores à reinicialização só aparecem com reindexação completa).
- `LUNES_START_BLOCK` não pode ser posterior ao primeiro bloco da factory: pares criados antes dele nunca são registrados e seus eventos são ignorados.
- Rodar `subql-node -f .` direto (sem o entrypoint) usa `dist/index.js` sem allowlist renderizada: o indexador ignora todos os eventos de contrato.
- Mudar a allowlist ou o schema exige reindexar do zero (`--db-schema` novo ou limpar o schema atual).

## Contagem e unidades

- Cada swap é contado uma vez no nível do usuário: o evento do router, ou o `Swap` de um par cujo `sender` **não** é um router autorizado (swap direto). Os eventos por salto de um swap roteado só alimentam `PairStats`.
- Valores crus de tokens diferentes nunca são somados: ficam por endereço de token em `WalletTokenStats` e `DailyTokenStats`, e por eixo (`volumeToken0`/`volumeToken1`) em `PairStats`, que é chaveado pelo endereço do par.
- Não há fonte de preço: `DailyProtocolStats.swapVolumeUsd` e `DailyTokenStats.volumeUsd` são `null`. Os campos antigos `WalletSummary.totalSwapVolumeIn/Out` e `totalLiquidityAdded/Removed` não são mais gravados (`null`).
- `StakingEvent.lockPeriodSeconds` está em segundos; o valor emitido (milissegundos) fica em `lockPeriodMs`.

## Entidades GraphQL

- `SwapEvent` — cada swap executado
- `LiquidityEvent` — add/remove de liquidez
- `VaultEvent` — depósitos/saques/trades no CopyVault
- `TradeEvent` — posições abertas/fechadas
- `WalletSummary` — agregados por carteira (atualizado em-place)
- `PairStats` — volume e contagens por par (atualizado em-place)
- `DailyProtocolStats` — métricas diárias do protocolo
- `Pair` — pares registrados pela factory autorizada
- `WalletTokenStats` / `DailyTokenStats` — valores crus por token
- `StakingEvent` — stake / unstake (com penalidade) / claim
- `GovernanceEvent` — propostas, votos, enfileiramento e execução
- `StakingRewardsEvent` — aportes nos pools de recompensa e distribuição

## Setup local (Docker)

### 1. Construir o projeto SubQuery

```bash
cd subquery-node
npm install
npm run codegen   # gera tipos TypeScript a partir do schema.graphql
npm run build     # compila os mappings → dist/
```

### 2. Subir com docker-compose

```bash
# Na raiz do projeto
docker compose -f docker-compose.dev.yml up subquery-node subquery-query --build
```

Portas:
- `subquery-node`: http://localhost:3010
- `subquery-query` (GraphQL Playground): http://localhost:3011

### 3. Configurar o spot-api

No `spot-api/.env` ou `docker/.env.docker`:

```env
SUBQUERY_ENDPOINT=http://subquery-query:3000   # Docker interno
# SUBQUERY_ENDPOINT=http://localhost:3011       # acesso local direto
SUBQUERY_ENABLED=true
```

### 4. Verificar indexação

```bash
# Status do indexer
curl http://localhost:3010/health

# Testar GraphQL
curl -X POST http://localhost:3011 \
  -H 'Content-Type: application/json' \
  -d '{"query":"{ _metadata { lastProcessedHeight indexerHealthy } }"}'
```

## Exemplos de queries GraphQL

### Swaps de um trader

```graphql
query {
  swapEvents(
    filter: { trader: { equalTo: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY" } }
    orderBy: BLOCK_NUMBER_DESC
    first: 10
  ) {
    nodes {
      id
      timestamp
      pairSymbol
      amountIn
      amountOut
    }
  }
}
```

### Leaderboard por número de swaps

```graphql
query {
  walletSummaries(
    orderBy: TOTAL_SWAP_COUNT_DESC
    first: 20
  ) {
    nodes {
      address
      totalSwapCount
      totalRealizedPnl
      winningTrades
      losingTrades
    }
  }
}
```

### Stats diárias dos últimos 7 dias

```graphql
query {
  dailyProtocolStats(
    orderBy: DATE_DESC
    first: 7
  ) {
    nodes {
      date
      swapCount
      uniqueTraders
      vaultDeposits
    }
  }
}
```

### Volume bruto por token em um dia

```graphql
query {
  dailyTokenStats(filter: { date: { equalTo: "2026-11-01" } }) {
    nodes {
      token
      swapVolumeIn
      swapVolumeOut
    }
  }
}
```

### Eventos do CopyVault de um leader

```graphql
query {
  vaultEvents(
    filter: {
      leader: { equalTo: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY" }
      kind: { equalTo: "TRADE_EXECUTED" }
    }
    orderBy: BLOCK_NUMBER_DESC
    first: 50
  ) {
    nodes {
      timestamp
      pairSymbol
      amountIn
      equityAfter
    }
  }
}
```

## Variáveis de ambiente do projeto SubQuery

Configuradas no `docker-compose.dev.yml` para os serviços `subquery-node` e `subquery-query`:

| Variável | Descrição | Default |
|----------|-----------|---------|
| `DB_USER` | Usuário PostgreSQL | `lunex` |
| `DB_PASS` | Senha PostgreSQL | `lunex_dev` |
| `DB_DATABASE` | Banco de dados | `lunex_subquery` |
| `DB_HOST` | Host do PostgreSQL | `postgres` |
| `START_BLOCK` | Bloco inicial de indexação | `1` |

## Configuração para produção

Em produção, atualizar `project.yaml`:

1. Definir `LUNES_WS_URL` (endpoint RPC de produção) e `LUNES_CHAIN_ID` (genesis hash da rede)
2. Definir `LUNEX_ALLOW_*` com os endereços reais (ver "Allowlist de emissores"); sem eles o entrypoint não sobe
3. Definir `LUNES_START_BLOCK` ≤ primeiro bloco da factory
4. Considerar usar o [SubQuery Managed Service](https://managedservice.subquery.network/) para hospedagem gerenciada

## Fallback para polling RPC direto

Se o `SUBQUERY_ENDPOINT` não estiver configurado ou o SubQuery estiver indisponível, o `socialIndexerService` automaticamente faz fallback para o modo de polling RPC direto via Polkadot.js (mais lento, mas funcional).

Logs indicam a fonte:
- `[SocialIndexer] SubQuery sync: N new events` → usando SubQuery ✅
- `[SocialIndexer] SubQuery sync failed, falling back to RPC` → usando RPC polling ⚠️
