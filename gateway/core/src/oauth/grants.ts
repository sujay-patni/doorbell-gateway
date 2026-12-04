import { b64urlDecode } from '../encoding.ts';
import type { InstallRecord } from '../storage.ts';
import { verifySignature } from '../tunnel.ts';

export interface GrantPayload {
  grantId: string;
  installId: string;
  clientId: string;
  clientName?: string;
  scopes: string[];
  createdAt: number;
  pairId?: string;
}

export const GRANT_TYP = 'doorbell-grant+jws';

/** Verifies a phone-signed grant (compact JWS) against the install key. Returns the payload or undefined. */
export async function verifyGrant(jws: unknown, install: InstallRecord): Promise<GrantPayload | undefined> {
  if (typeof jws !== 'string' || jws.length > 8192) return undefined;
  const parts = jws.split('.');
  if (parts.length !== 3) return undefined;
  const [h, p, sig] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  } catch {
    return undefined;
  }
  if (header['alg'] !== install.alg || header['typ'] !== GRANT_TYP) return undefined;
  if (!(await verifySignature(install, sig, `${h}.${p}`))) return undefined;
  const scopes = payload['scopes'];
  if (
    typeof payload['grantId'] !== 'string' ||
    !/^g_[A-Za-z0-9_-]{8,64}$/.test(payload['grantId']) ||
    payload['installId'] !== install.id ||
    typeof payload['clientId'] !== 'string' ||
    !Array.isArray(scopes) ||
    scopes.length === 0 ||
    !scopes.every((s) => typeof s === 'string') ||
    typeof payload['createdAt'] !== 'number'
  ) {
    return undefined;
  }
  return {
    grantId: payload['grantId'],
    installId: install.id,
    clientId: payload['clientId'],
    ...(typeof payload['clientName'] === 'string' && { clientName: payload['clientName'].slice(0, 128) }),
    scopes: scopes as string[],
    createdAt: payload['createdAt'],
    ...(typeof payload['pairId'] === 'string' && { pairId: payload['pairId'] }),
  };
}
