import { config } from '../../config';

export function buildSignedBody<T extends Record<string, unknown>>(
  fields: T,
): T & {
  nonce: string;
  timestamp: number;
  signature: string;
} {
  const timestamp = Date.now();

  return {
    ...fields,
    nonce: `test-nonce-${timestamp}`,
    timestamp,
    signature: 'signed-payload',
  };
}

/** Signed-read proof for GET reads: carried in the X-Lunex-* headers, never in the URL. */
export function buildSignedReadHeaders() {
  const timestamp = Date.now();

  return {
    'X-Lunex-Nonce': `test-nonce-${timestamp}`,
    'X-Lunex-Timestamp': String(timestamp),
    'X-Lunex-Signature': 'signed-payload',
  };
}

export const ADMIN_AUTH_HEADER = {
  Authorization: `Bearer ${config.adminSecret}`,
};
