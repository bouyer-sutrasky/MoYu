import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { passkeyCredentials, type Database, type PasskeyCredential } from '@moyu/db';

import type { ApiConfig } from '../../src/config';

export interface SeededPasskey {
  credential: PasskeyCredential;
  privateKey: KeyObject;
  credentialId: string;
}

/**
 * Encodes an ES256 (P-256) COSE public key for a credential whose assertion the
 * test signs locally. Only the WebAuthn verification path is exercised; no
 * browser is involved.
 */
function coseEc2PublicKey(x: Buffer, y: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
}

export async function seedPasskey(
  database: Database,
  ownerId: string,
  label: string,
): Promise<SeededPasskey> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.x || !jwk.y) {
    throw new Error('generated EC key is missing coordinates');
  }
  const credentialId = `cred-${randomUUID()}`;
  const [credential] = await database
    .insert(passkeyCredentials)
    .values({
      ownerId,
      credentialId,
      publicKey: coseEc2PublicKey(
        Buffer.from(jwk.x, 'base64url'),
        Buffer.from(jwk.y, 'base64url'),
      ).toString('base64url'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      label,
    })
    .returning();
  if (!credential) {
    throw new Error(`credential seed failed for ${label}`);
  }
  return { credential, privateKey, credentialId };
}

export function signAssertion(
  config: ApiConfig,
  input: { challenge: string; passkey: SeededPasskey; counter?: number },
): Record<string, unknown> {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: input.challenge,
      origin: config.webauthnOrigin,
      crossOrigin: false,
    }),
  ).toString('base64url');
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(config.webauthnRpId).digest(),
    // UP + UV, counter from the stored credential.
    Buffer.from([0x05, 0x00, 0x00, 0x00, input.counter ?? 0]),
  ]);
  const clientDataHash = createHash('sha256')
    .update(Buffer.from(clientDataJSON, 'base64url'))
    .digest();
  const signature = sign(
    'sha256',
    Buffer.concat([authenticatorData, clientDataHash]),
    input.passkey.privateKey,
  );

  return {
    id: input.passkey.credentialId,
    rawId: input.passkey.credentialId,
    type: 'public-key',
    response: {
      clientDataJSON,
      authenticatorData: authenticatorData.toString('base64url'),
      signature: signature.toString('base64url'),
    },
    clientExtensionResults: {},
  };
}

export async function findCredential(
  database: Database,
  credentialRowId: string,
): Promise<PasskeyCredential | undefined> {
  const [row] = await database
    .select()
    .from(passkeyCredentials)
    .where(eq(passkeyCredentials.id, credentialRowId));
  return row;
}
