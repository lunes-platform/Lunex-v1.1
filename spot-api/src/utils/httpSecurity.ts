import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { CorsOptions } from 'cors';
import type { HelmetOptions } from 'helmet';

/**
 * Security headers for a JSON API. Nothing served here is meant to render
 * as a document, so CSP denies everything and framing is forbidden.
 * HSTS only in production (TLS terminates at nginx in front of the API).
 */
export function buildHelmetOptions(isProd: boolean): HelmetOptions {
  return {
    hsts: isProd
      ? { maxAge: 31536000, includeSubDomains: true, preload: true }
      : false,
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'no-referrer' },
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    // Token logos (/tokens) are loaded cross-origin by the DEX UI.
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  };
}

/**
 * CORS: production uses the explicit allowlist; development reflects any
 * origin for local DX. Credentials are never enabled — the API authenticates
 * with signatures / bearer headers, not cookies — so a reflected origin can
 * never be combined with `Access-Control-Allow-Credentials: true`.
 */
export function buildCorsOptions(input: {
  isProd: boolean;
  allowedOrigins: string[];
}): CorsOptions {
  return {
    origin: (origin, callback) => {
      if (!input.isProd) return callback(null, true);
      // No Origin (server-to-server, CLI, MCP): strict routes are enforced
      // separately in index.ts.
      if (!origin) return callback(null, true);
      if (input.allowedOrigins.includes(origin)) return callback(null, true);
      callback(new Error('CORS: origin not allowed'));
    },
    credentials: false,
    maxAge: 86400,
  };
}

/**
 * Headers a reverse proxy adds. The reverse proxy always sets
 * X-Forwarded-For and X-Forwarded-Proto, so none of these may reach the
 * internal listener.
 */
export const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
] as const;

function carriesForwardingHeaders(req: Request): boolean {
  return FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined);
}

/**
 * INTERNAL_HTTP_PORT: an optional second listener for service-to-service
 * calls on the private network. Blank means disabled (0). Any other value
 * must be a TCP port distinct from the public HTTP and WebSocket ports.
 */
export function parseInternalHttpPort(
  raw: string | undefined,
  ports: { port: number; wsPort: number },
): number {
  const value = (raw ?? '').trim();
  if (!value) return 0;
  const port = /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid INTERNAL_HTTP_PORT "${value}" (expected a TCP port 1-65535, or blank to disable)`,
    );
  }
  if (port === ports.port || port === ports.wsPort) {
    throw new Error(
      `INTERNAL_HTTP_PORT ${port} must differ from PORT (${ports.port}) and WS_PORT (${ports.wsPort})`,
    );
  }
  return port;
}

export type HttpsEnforcerOptions = {
  /**
   * Local port of the internal listener (0/undefined = none). The choice is
   * made from the socket that accepted the connection, never from a header.
   */
  internalPort?: number;
};

/**
 * Production HTTPS enforcement. The redirect target is the configured
 * canonical origin — never the client-supplied Host header (open redirect /
 * host header injection, BE-22). Non-idempotent methods are refused instead
 * of redirected (a 301 would silently replay them as GET).
 *
 * Requests accepted by the internal listener come straight from services on
 * the private network (plain HTTP by design) and pass through, unless they
 * carry forwarding headers: proxied traffic must use the public listener.
 * Authentication (admin bearer, signatures) is unchanged on both listeners.
 */
export function createHttpsEnforcer(
  publicApiOrigin: string,
  options: HttpsEnforcerOptions = {},
): RequestHandler {
  let origin: string | null = null;
  try {
    const url = new URL(publicApiOrigin);
    if (url.protocol === 'https:') origin = url.origin;
  } catch {
    origin = null;
  }
  const internalPort =
    options.internalPort && options.internalPort > 0 ? options.internalPort : 0;

  return (req: Request, res: Response, next: NextFunction) => {
    if (internalPort && req.socket?.localPort === internalPort) {
      if (carriesForwardingHeaders(req)) {
        return res.status(400).json({
          error: 'Forwarded requests are not accepted on the internal listener',
          code: 'INTERNAL_LISTENER_FORWARDED',
        });
      }
      return next();
    }
    if (req.headers['x-forwarded-proto'] === 'https') return next();
    if (!origin || (req.method !== 'GET' && req.method !== 'HEAD')) {
      return res
        .status(400)
        .json({ error: 'HTTPS required', code: 'HTTPS_REQUIRED' });
    }
    const target = new URL(req.originalUrl || '/', origin);
    if (target.origin !== origin) {
      return res
        .status(400)
        .json({ error: 'HTTPS required', code: 'HTTPS_REQUIRED' });
    }
    return res.redirect(301, `${origin}${target.pathname}${target.search}`);
  };
}
