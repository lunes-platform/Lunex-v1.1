/**
 * Production transport policy with an internal listener.
 *
 * The public listener (PORT) is the one the reverse proxy forwards to; it
 * keeps requiring X-Forwarded-Proto: https. The internal listener
 * (INTERNAL_HTTP_PORT) is reached only by services on the private network
 * (listing relayer, admin server actions). Which listener accepted the
 * connection is a property of the socket, so no request header can select
 * it, and the internal listener refuses anything that was proxied.
 */
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  FORWARDING_HEADERS,
  createHttpsEnforcer,
  parseInternalHttpPort,
} from '../../utils/httpSecurity';

const PUBLIC_ORIGIN = 'https://api.lunex.io';

type Reply = { status: number; location?: string; body: string };

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
}

function send(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            location: res.headers.location,
            body,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('HTTPS enforcement with an internal listener', () => {
  const publicServer = http.createServer();
  const internalServer = http.createServer();
  const plainServer = http.createServer();
  let publicPort = 0;
  let internalPort = 0;
  let plainPort = 0;

  function appWith(options?: { internalPort?: number }) {
    const app = express();
    app.use(createHttpsEnforcer(PUBLIC_ORIGIN, options));
    app.all('*', (_req, res) => res.json({ ok: true }));
    return app;
  }

  beforeAll(async () => {
    publicPort = await listen(publicServer);
    internalPort = await listen(internalServer);
    plainPort = await listen(plainServer);
    const app = appWith({ internalPort });
    publicServer.on('request', app);
    internalServer.on('request', app);
    // Same middleware without an internal listener configured.
    plainServer.on('request', appWith());
  });

  afterAll(async () => {
    await Promise.all(
      [publicServer, internalServer, plainServer].map(
        (s) => new Promise((resolve) => s.close(resolve)),
      ),
    );
  });

  describe('internal listener', () => {
    it('accepts a direct POST without forwarding headers', async () => {
      const res = await send(
        internalPort,
        'POST',
        '/api/v1/listing/1/activate',
      );
      expect(res.status).toBe(200);
    });

    it('answers a direct GET without redirecting to the public origin', async () => {
      const res = await send(internalPort, 'GET', '/health');
      expect(res.status).toBe(200);
      expect(res.location).toBeUndefined();
    });

    it.each(FORWARDING_HEADERS.map((h) => [h]))(
      'refuses a request carrying %s (proxied traffic never uses this listener)',
      async (header) => {
        const value =
          header === 'forwarded' ? 'for=203.0.113.9;proto=https' : 'https';
        const res = await send(internalPort, 'POST', '/api/v1/admin/x', {
          [header]: header === 'x-forwarded-for' ? '203.0.113.9' : value,
        });
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body).code).toBe('INTERNAL_LISTENER_FORWARDED');
      },
    );
  });

  describe('public listener keeps the HTTPS requirement', () => {
    it('refuses a POST without X-Forwarded-Proto', async () => {
      const res = await send(publicPort, 'POST', '/api/v1/listing/1/activate');
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).code).toBe('HTTPS_REQUIRED');
    });

    it('redirects a GET without X-Forwarded-Proto to the public origin', async () => {
      const res = await send(publicPort, 'GET', '/health');
      expect(res.status).toBe(301);
      expect(res.location).toBe(`${PUBLIC_ORIGIN}/health`);
    });

    it('cannot be switched to the internal policy by request headers', async () => {
      const clientHeaders: Array<Record<string, string>> = [
        { Host: `127.0.0.1:${internalPort}` },
        { 'X-Forwarded-Port': String(internalPort) },
        { 'X-Forwarded-Proto': 'http' },
        { 'X-Internal-Request': '1' },
        { Forwarded: `host=127.0.0.1:${internalPort};proto=http` },
      ];
      for (const headers of clientHeaders) {
        const res = await send(publicPort, 'POST', '/api/v1/admin/x', headers);
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body).code).toBe('HTTPS_REQUIRED');
      }
    });

    it('passes a request the proxy marked as https', async () => {
      const res = await send(publicPort, 'POST', '/api/v1/orders', {
        'X-Forwarded-Proto': 'https',
      });
      expect(res.status).toBe(200);
    });
  });

  it('without an internal port every listener requires https', async () => {
    const res = await send(plainPort, 'POST', '/api/v1/listing/1/activate');
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).code).toBe('HTTPS_REQUIRED');
  });
});

describe('INTERNAL_HTTP_PORT parsing', () => {
  const ports = { port: 4000, wsPort: 4001 };

  it('is disabled when unset or blank', () => {
    expect(parseInternalHttpPort(undefined, ports)).toBe(0);
    expect(parseInternalHttpPort('', ports)).toBe(0);
    expect(parseInternalHttpPort('  ', ports)).toBe(0);
  });

  it('accepts a dedicated TCP port', () => {
    expect(parseInternalHttpPort('4002', ports)).toBe(4002);
  });

  it.each([['4000'], ['4001']])(
    'refuses %s because it is already the public or WebSocket port',
    (raw) => {
      expect(() => parseInternalHttpPort(raw, ports)).toThrow(
        /INTERNAL_HTTP_PORT/,
      );
    },
  );

  it.each([['0'], ['-1'], ['70000'], ['abc'], ['0x10'], ['4002.5']])(
    'refuses the malformed value %s',
    (raw) => {
      expect(() => parseInternalHttpPort(raw, ports)).toThrow(
        /INTERNAL_HTTP_PORT/,
      );
    },
  );
});
