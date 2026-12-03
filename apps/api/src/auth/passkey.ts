import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type VerifiedAuthenticationResponse,
  type VerifiedRegistrationResponse,
} from '@simplewebauthn/server';

import type { PasskeyCredential } from '@moyu/db';

import type { ApiConfig } from '../config';

/**
 * Per-account WebAuthn user handle. It is derived from the durable owner UUID,
 * so an authenticator keeps one discoverable user per MoYu account across
 * registration and recovery. It is not a secret.
 */
function accountUserHandle(ownerId: string) {
  return new Uint8Array(new TextEncoder().encode(`moyu-account-v1:${ownerId}`));
}

export interface WebAuthnAccount {
  id: string;
  loginName: string | null;
  displayName: string;
}

export interface CredentialDescriptor {
  id: string;
  transports: string[];
}

function descriptors(credentials: CredentialDescriptor[]) {
  return credentials.map((credential) => ({
    id: credential.id,
    transports: credential.transports,
  }));
}

export function generateRegistrationOptionsFor(
  config: ApiConfig,
  account: WebAuthnAccount,
  activeCredentials: CredentialDescriptor[],
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: config.webauthnRpName,
    rpID: config.webauthnRpId,
    userName: account.loginName ?? account.displayName,
    userID: accountUserHandle(account.id),
    userDisplayName: account.displayName,
    attestationType: 'none',
    excludeCredentials: descriptors(activeCredentials),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
    },
    timeout: 60_000,
  });
}

export function generateAuthenticationOptionsFor(
  config: ApiConfig,
  activeCredentials: CredentialDescriptor[],
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: config.webauthnRpId,
    allowCredentials: descriptors(activeCredentials),
    userVerification: 'required',
    timeout: 60_000,
  });
}

export function verifyRegistration(
  config: ApiConfig,
  input: { response: RegistrationResponseJSON; expectedChallenge: string },
): Promise<VerifiedRegistrationResponse> {
  return verifyRegistrationResponse({
    response: input.response,
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: config.webauthnOrigin,
    expectedRPID: config.webauthnRpId,
    requireUserVerification: true,
  });
}

export function verifyAuthentication(
  config: ApiConfig,
  input: {
    response: AuthenticationResponseJSON;
    expectedChallenge: string;
    credential: PasskeyCredential;
  },
): Promise<VerifiedAuthenticationResponse> {
  return verifyAuthenticationResponse({
    response: input.response,
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: config.webauthnOrigin,
    expectedRPID: config.webauthnRpId,
    credential: {
      id: input.credential.credentialId,
      publicKey: Buffer.from(input.credential.publicKey, 'base64url'),
      counter: input.credential.counter,
      transports: input.credential.transports,
    },
    requireUserVerification: true,
  });
}

export function toCredentialDescriptor(credential: PasskeyCredential): CredentialDescriptor {
  return { id: credential.credentialId, transports: credential.transports };
}
