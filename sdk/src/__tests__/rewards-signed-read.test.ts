/**
 * Signed reads carry their proof (nonce, timestamp, signature) in the X-Lunex-*
 * headers. The URL only holds the non-secret filters.
 */
import { RewardsModule } from '../modules/rewards';
import { HttpClient } from '../http-client';

const ADDRESS = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const proof = { nonce: 'nonce-12345678', timestamp: 1710000000000, signature: '0xsig' };

function makeModule() {
  const get = jest.fn().mockResolvedValue({ pending: {}, history: [] });
  return { module: new RewardsModule({ get } as unknown as HttpClient), get };
}

describe('RewardsModule signed reads', () => {
  it('getPending sends the proof in headers, not in the query', async () => {
    const { module, get } = makeModule();
    await module.getPending({ address: ADDRESS, ...proof });
    const [url, params, options] = get.mock.calls[0];
    expect(url).toBe('/api/v1/rewards/pending');
    expect(params).toEqual({ address: ADDRESS });
    expect(options).toEqual({
      headers: {
        'X-Lunex-Nonce': proof.nonce,
        'X-Lunex-Timestamp': String(proof.timestamp),
        'X-Lunex-Signature': proof.signature,
      },
    });
  });

  it('getHistory keeps limit in the query and the proof in headers', async () => {
    const { module, get } = makeModule();
    await module.getHistory({ address: ADDRESS, limit: 25, ...proof });
    const [url, params, options] = get.mock.calls[0];
    expect(url).toBe('/api/v1/rewards/history');
    expect(params).toEqual({ address: ADDRESS, limit: 25 });
    expect(JSON.stringify(params)).not.toContain(proof.signature);
    expect(options.headers['X-Lunex-Signature']).toBe(proof.signature);
  });
});
