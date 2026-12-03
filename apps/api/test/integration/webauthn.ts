import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { passkeyCredentials, type Database, type PasskeyCredential } from '@moyu/db';

import type { ApiConfig } from '../../src/config';

export interface SeededPasskey {
  credential: PasskeyCredential;
  privateKey: KeyObject;
  credentialId: string;
  cosePublicKey: Buffer;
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

export interface PasskeyMaterial {
  privateKey: KeyObject;
  credentialId: string;
  cosePublicKey: Buffer;
}

export function generatePasskeyMaterial(): PasskeyMaterial {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.x || !jwk.y) {
    throw new Error('generated EC key is missing coordinates');
  }
  return {
    privateKey,
    credentialId: `cred-${randomUUID()}`,
    cosePublicKey: coseEc2PublicKey(
      Buffer.from(jwk.x, 'base64url'),
      Buffer.from(jwk.y, 'base64url'),
    ),
  };
}

export async function seedPasskey(
  database: Database,
  ownerId: string,
  label: string,
): Promise<SeededPasskey> {
  const { privateKey, credentialId, cosePublicKey } = generatePasskeyMaterial();
  const [credential] = await database
    .insert(passkeyCredentials)
    .values({
      ownerId,
      credentialId,
      publicKey: cosePublicKey.toString('base64url'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      label,
    })
    .returning();
  if (!credential) {
    throw new Error(`credential seed failed for ${label}`);
  }
  return { credential, privateKey, credentialId, cosePublicKey };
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

function cborLength(major: number, length: number): Buffer {
  if (length < 24) {
    return Buffer.from([(major << 5) | length]);
  }
  if (length < 256) {
    return Buffer.from([(major << 5) | 24, length]);
  }
  const buffer = Buffer.alloc(3);
  buffer[0] = (major << 5) | 25;
  buffer.writeUInt16BE(length, 1);
  return buffer;
}

function cborBytes(value: Buffer): Buffer {
  return Buffer.concat([cborLength(2, value.length), value]);
}

function cborText(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([cborLength(3, bytes.length), bytes]);
}

function attestationObject(authData: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa3]),
    cborText('fmt'),
    cborText('none'),
    cborText('attStmt'),
    Buffer.from([0xa0]),
    cborText('authData'),
    cborBytes(authData),
  ]);
}

/**
 * Builds a valid `fmt: none` WebAuthn registration response for a local key.
 * This exercises the real registration verification and its transactional
 * authorization checks without a browser.
 */
export function buildRegistrationResponse(
  config: ApiConfig,
  input: { challenge: string; cosePublicKey: Buffer; credentialId?: string },
): Record<string, unknown> {
  const credentialId = input.credentialId ?? `cred-${randomUUID()}`;
  const credentialIdBytes = Buffer.from(credentialId, 'utf8');
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(0);
  const authData = Buffer.concat([
    createHash('sha256').update(config.webauthnRpId).digest(),
    Buffer.from([0x45]), // UP + UV + attested credential data
    counter,
    Buffer.alloc(16), // AAGUID
    (() => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialIdBytes.length);
      return length;
    })(),
    credentialIdBytes,
    input.cosePublicKey,
  ]);
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge: input.challenge,
      origin: config.webauthnOrigin,
      crossOrigin: false,
    }),
  ).toString('base64url');

  return {
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    response: {
      clientDataJSON,
      attestationObject: attestationObject(authData).toString('base64url'),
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
