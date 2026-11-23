// The asymmetric tools speak the units and ranges of the backend: amounts are
// human token units (spot-api scales them by 1e12 before going on-chain, so a
// planck value would be scaled twice), fees are 0..1000 bps and booleans are
// real booleans.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const STRATEGY_ID = '11111111-1111-1111-1111-111111111111';
const PAIR = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

type Captured = { url?: string; body?: Record<string, unknown> };

async function withServer(
  run: (client: Client, captured: Captured) => Promise<void>,
) {
  const captured: Captured = {};
  const api = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      captured.url = req.url;
      captured.body = raw ? JSON.parse(raw) : undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as AddressInfo).port;

  const client = new Client({
    name: 'asymmetric-tools-test',
    version: '1.0.0',
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/index.ts'],
    stderr: 'pipe',
    env: {
      ...(process.env as Record<string, string>),
      LUNEX_SPOT_API_URL: `http://127.0.0.1:${port}`,
      LUNEX_AGENT_API_KEY: 'lnx_test_key',
    },
  });
  await client.connect(transport);
  try {
    await run(client, captured);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  }
}

async function callExpectingError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const outcome = await client.callTool({ name, arguments: args }).then(
    (result) => ((result as { isError?: boolean }).isError ? result : null),
    (err: unknown) => err,
  );
  assert.ok(outcome, `expected ${name} to fail`);
  return JSON.stringify(outcome, Object.getOwnPropertyNames(outcome as object));
}

const createArgs = (overrides: Record<string, unknown> = {}) => ({
  pairAddress: PAIR,
  buyK: '1000',
  buyMaxCapacity: '10000',
  sellMaxCapacity: '8000',
  ...overrides,
});

test('amount fields are documented as human token units, never plancks', async () => {
  await withServer(async (client) => {
    const { tools } = await client.listTools();
    const property = (tool: string, field: string) => {
      const schema = tools.find((item) => item.name === tool)?.inputSchema as {
        properties: Record<string, { description: string }>;
      };
      return schema.properties[field].description;
    };

    const amountFields: Array<[string, string]> = [
      ['agent_update_curve_parameters', 'newMaxCapacity'],
      ['agent_create_asymmetric_strategy', 'buyK'],
      ['agent_create_asymmetric_strategy', 'buyMaxCapacity'],
      ['agent_create_asymmetric_strategy', 'sellMaxCapacity'],
    ];
    for (const [tool, field] of amountFields) {
      const description = property(tool, field);
      assert.match(description, /human token units/i, `${tool}.${field}`);
      assert.match(description, /not plancks/i, `${tool}.${field}`);
      assert.doesNotMatch(description, /in plancks/i, `${tool}.${field}`);
    }

    assert.match(
      property('agent_update_curve_parameters', 'newFeeTargetBps'),
      /0.{1,3}1000/,
    );
  });
});

test('update tool accepts fee 0 and forwards a human-unit capacity untouched', async () => {
  await withServer(async (client, captured) => {
    await client.callTool({
      name: 'agent_update_curve_parameters',
      arguments: {
        strategyId: STRATEGY_ID,
        isBuySide: false,
        newMaxCapacity: '1000.5',
        newFeeTargetBps: 0,
      },
    });

    assert.equal(captured.url, '/api/v1/asymmetric/agent/update-curve');
    assert.equal(captured.body?.newFeeTargetBps, 0);
    assert.equal(captured.body?.newMaxCapacity, '1000.5');
    assert.equal(captured.body?.isBuySide, false);
  });
});

test('update tool accepts the backend maximum fee of 1000 bps', async () => {
  await withServer(async (client, captured) => {
    await client.callTool({
      name: 'agent_update_curve_parameters',
      arguments: {
        strategyId: STRATEGY_ID,
        isBuySide: true,
        newFeeTargetBps: 1000,
      },
    });

    assert.equal(captured.body?.newFeeTargetBps, 1000);
  });
});

test('update tool rejects a fee above 1000 bps without calling the API', async () => {
  await withServer(async (client, captured) => {
    const error = await callExpectingError(
      client,
      'agent_update_curve_parameters',
      { strategyId: STRATEGY_ID, isBuySide: false, newFeeTargetBps: 1001 },
    );

    assert.match(error, /newFeeTargetBps/);
    assert.equal(captured.url, undefined);
  });
});

test('create tool rejects a non-boolean isAutoRebalance without calling the API', async () => {
  await withServer(async (client, captured) => {
    const error = await callExpectingError(
      client,
      'agent_create_asymmetric_strategy',
      createArgs({ isAutoRebalance: 'nope' }),
    );

    assert.match(error, /isAutoRebalance/);
    assert.equal(captured.url, undefined);
  });
});

test('create tool sends isAutoRebalance as a real boolean and defaults to true', async () => {
  await withServer(async (client, captured) => {
    await client.callTool({
      name: 'agent_create_asymmetric_strategy',
      arguments: createArgs({ isAutoRebalance: false }),
    });
    assert.equal(captured.url, '/api/v1/asymmetric/agent/create-strategy');
    assert.equal(captured.body?.isAutoRebalance, false);

    await client.callTool({
      name: 'agent_create_asymmetric_strategy',
      arguments: createArgs(),
    });
    assert.equal(captured.body?.isAutoRebalance, true);
    assert.equal(captured.body?.buyK, '1000');
  });
});
