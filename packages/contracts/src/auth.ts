import { z } from 'zod';

import { isoTimestampSchema, uuidSchema } from './common';

export const accountRoleSchema = z.enum(['admin', 'member']);
export const accountStatusSchema = z.enum(['active', 'disabled']);
export const accountAuthMethodSchema = z.enum(['name', 'passkey']);

export type AccountRole = z.infer<typeof accountRoleSchema>;
export type AccountStatus = z.infer<typeof accountStatusSchema>;
export type AccountAuthMethod = z.infer<typeof accountAuthMethodSchema>;

/**
 * Public bootstrap state. It deliberately contains no credential identifiers;
 * it only tells the client whether first registration is still open or whether
 * a server-generated recovery code is required.
 *
 * `accountsEnabled` is the stage-1 safety gate: multi-account login stays closed
 * until the per-owner organisation surface exists. With it off only the
 * administrator can start a session.
 */
export const authStateDataSchema = z.object({
  initialized: z.boolean(),
  activeCredentialCount: z.number().int().nonnegative(),
  setupOpen: z.boolean(),
  recoveryOpen: z.boolean(),
  accountsEnabled: z.boolean(),
  rpId: z.string().min(1),
  origin: z.string().url(),
});

export type AuthStateData = z.infer<typeof authStateDataSchema>;

export const authStateResponseSchema = z.object({
  data: authStateDataSchema,
  requestId: z.string().min(1),
});

export const passkeyCredentialSummarySchema = z.object({
  id: uuidSchema,
  label: z.string().nullable(),
  deviceType: z.string().nullable(),
  backedUp: z.boolean(),
  transports: z.array(z.string()),
  createdAt: isoTimestampSchema,
  lastUsedAt: isoTimestampSchema.nullable(),
});

export type PasskeyCredentialSummary = z.infer<typeof passkeyCredentialSummarySchema>;

export const sessionSummarySchema = z.object({
  id: uuidSchema,
  userAgent: z.string().nullable(),
  authMethod: accountAuthMethodSchema,
  createdAt: isoTimestampSchema,
  lastUsedAt: isoTimestampSchema,
  expiresAt: isoTimestampSchema,
  current: z.boolean(),
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const accountSummarySchema = z.object({
  id: uuidSchema,
  loginName: z.string().nullable(),
  displayName: z.string().min(1),
  role: accountRoleSchema,
  status: accountStatusSchema,
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const authMeDataSchema = z.object({
  owner: accountSummarySchema.extend({
    loginName: z.string().nullable(),
    loginVerificationRequired: z.boolean(),
  }),
  session: sessionSummarySchema,
  credentials: z.array(passkeyCredentialSummarySchema),
  /** Server-side administrator unlock state for the current session. */
  adminUnlocked: z.boolean(),
  /** True when this administrator session can still complete an unlock ceremony. */
  adminUnlockable: z.boolean(),
});

export type AuthMeData = z.infer<typeof authMeDataSchema>;

export const authMeResponseSchema = z.object({
  data: authMeDataSchema,
  requestId: z.string().min(1),
});

export const bootstrapExchangeInputSchema = z.object({
  code: z
    .string()
    .trim()
    .min(8)
    .max(64)
    .regex(/^[A-Za-z0-9 -]+$/, { message: 'must contain only letters, digits and separators' }),
});

export type BootstrapExchangeInput = z.infer<typeof bootstrapExchangeInputSchema>;

export const bootstrapExchangeDataSchema = z.object({
  purpose: z.enum(['initial', 'recovery', 'enrollment']),
  account: accountSummarySchema.pick({ loginName: true, displayName: true, role: true }),
  expiresAt: isoTimestampSchema,
  registrationExpiresAt: isoTimestampSchema,
});

export type BootstrapExchangeData = z.infer<typeof bootstrapExchangeDataSchema>;

/**
 * The WebAuthn options are produced and consumed by @simplewebauthn; the shared
 * contract only fixes the ceremony envelope so both ends exchange one JSON
 * object without inventing a second options shape.
 */
export const ceremonyOptionsSchema = z.object({
  ceremonyId: uuidSchema,
  optionsJSON: z.record(z.string(), z.unknown()),
});

export type CeremonyOptions = z.infer<typeof ceremonyOptionsSchema>;

export const registrationOptionsInputSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
});

export type RegistrationOptionsInput = z.infer<typeof registrationOptionsInputSchema>;

export const registrationVerifyInputSchema = z.object({
  ceremonyId: uuidSchema,
  response: z.record(z.string(), z.unknown()),
});

export type RegistrationVerifyInput = z.infer<typeof registrationVerifyInputSchema>;

export const registrationVerifyDataSchema = z.object({
  credential: passkeyCredentialSummarySchema,
  account: accountSummarySchema,
  /** True when the bootstrap ceremony also created a signed-in session. */
  signedIn: z.boolean(),
});

export type RegistrationVerifyData = z.infer<typeof registrationVerifyDataSchema>;

export const loginVerifyInputSchema = registrationVerifyInputSchema;

export type LoginVerifyInput = z.infer<typeof loginVerifyInputSchema>;

export const loginVerifyDataSchema = z.object({
  me: authMeDataSchema,
  expiresAt: isoTimestampSchema,
});

export type LoginVerifyData = z.infer<typeof loginVerifyDataSchema>;

/**
 * Step one of name login. The server either creates a name-only session or, for
 * an account that enabled login verification, returns that account's WebAuthn
 * challenge. The response never lists accounts.
 */
export const accountLoginInputSchema = z.object({
  loginName: z.string().trim().min(1).max(64),
});

export type AccountLoginInput = z.infer<typeof accountLoginInputSchema>;

export const accountLoginDataSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('signed_in'),
    me: authMeDataSchema,
    expiresAt: isoTimestampSchema,
  }),
  z.object({
    status: z.literal('passkey_required'),
    ceremonyId: uuidSchema,
    optionsJSON: z.record(z.string(), z.unknown()),
    account: accountSummarySchema.pick({ loginName: true, displayName: true, role: true }),
  }),
]);

export type AccountLoginData = z.infer<typeof accountLoginDataSchema>;

export const adminUnlockDataSchema = z.object({
  unlocked: z.boolean(),
  unlockedAt: isoTimestampSchema.nullable(),
});

export type AdminUnlockData = z.infer<typeof adminUnlockDataSchema>;

export const adminUnlockVerifyDataSchema = z.object({
  unlocked: z.literal(true),
  unlockedAt: isoTimestampSchema,
  me: authMeDataSchema,
});

export type AdminUnlockVerifyData = z.infer<typeof adminUnlockVerifyDataSchema>;

export const accountVerificationInputSchema = z.object({
  required: z.boolean(),
});

export type AccountVerificationInput = z.infer<typeof accountVerificationInputSchema>;

export const accountVerificationDataSchema = z.object({
  loginVerificationRequired: z.boolean(),
  sessionsRevoked: z.number().int().nonnegative(),
  /** True when the toggle signed this browser out because it was name-only. */
  signedOut: z.boolean(),
});

export type AccountVerificationData = z.infer<typeof accountVerificationDataSchema>;

export const revokeSessionDataSchema = z.object({
  revoked: z.literal(true),
});

export const credentialListDataSchema = z.object({
  credentials: z.array(passkeyCredentialSummarySchema),
});

export const sessionListDataSchema = z.object({
  sessions: z.array(sessionSummarySchema),
});

export const logoutDataSchema = z.object({
  revoked: z.literal(true),
});

/**
 * Per-member GitHub Fine-grained PAT status. The plaintext token is never
 * returned after saving; only the verified GitHub identity and a short suffix
 * preview are exposed.
 */
export const ownerGithubTokenSummarySchema = z.object({
  configured: z.boolean(),
  githubLogin: z.string().nullable(),
  githubUserId: z.number().int().positive().nullable(),
  tokenPreview: z.string().nullable(),
  updatedAt: isoTimestampSchema.nullable(),
});

export type OwnerGithubTokenSummary = z.infer<typeof ownerGithubTokenSummarySchema>;

export const ownerGithubTokenDataSchema = z.object({
  githubToken: ownerGithubTokenSummarySchema,
});

export type OwnerGithubTokenData = z.infer<typeof ownerGithubTokenDataSchema>;

export const saveOwnerGithubTokenInputSchema = z
  .object({
    token: z.string().trim().min(10).max(512),
  })
  .strict();

export type SaveOwnerGithubTokenInput = z.infer<typeof saveOwnerGithubTokenInputSchema>;
