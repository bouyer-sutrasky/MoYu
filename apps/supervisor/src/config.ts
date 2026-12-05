import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { repositoryCheckCommandsSchema } from '@moyu/contracts';
import { z } from 'zod';

const postgresUrlSchema = z.string().refine((value) => /^postgres(ql)?:\/\//.test(value), {
  message: 'must be a postgres:// or postgresql:// URL',
});

const pinnedInstanceSchema = z
  .object({
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    profile: z.string().regex(/^[A-Za-z0-9._-]+$/),
    dshPort: z.number().int().min(1024).max(65_535),
    bridgePort: z.number().int().min(1024).max(65_535),
    /** Optional per-repository low-privilege runtime identity. */
    runtimeUid: z.number().int().min(1).max(2_147_483_647).optional(),
    runtimeGid: z.number().int().min(1).max(2_147_483_647).optional(),
    runtimeHome: z.string().min(1).optional(),
    /** Optional per-repository check identity; must differ from the supervisor. */
    checkUid: z.number().int().min(1).max(2_147_483_647).optional(),
    checkGid: z.number().int().min(1).max(2_147_483_647).optional(),
    checkHome: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const runtimeParts = [value.runtimeUid, value.runtimeGid, value.runtimeHome].filter(
      (item) => item !== undefined,
    ).length;
    if (runtimeParts !== 0 && runtimeParts !== 3) {
      context.addIssue({
        code: 'custom',
        message: 'runtimeUid, runtimeGid and runtimeHome must be set together',
      });
    }
    const checkParts = [value.checkUid, value.checkGid, value.checkHome].filter(
      (item) => item !== undefined,
    ).length;
    if (checkParts !== 0 && checkParts !== 3) {
      context.addIssue({
        code: 'custom',
        message: 'checkUid, checkGid and checkHome must be set together',
      });
    }
  });

const instancesFileSchema = z
  .object({
    instances: z.array(pinnedInstanceSchema).default([]),
    portRange: z
      .object({
        start: z.number().int().min(1024).max(65_535).default(3401),
        end: z.number().int().min(1024).max(65_535).default(3499),
      })
      .default({ start: 3401, end: 3499 }),
  })
  .strict();

const environmentSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    SUPERVISOR_HOST: z.string().min(1).default('127.0.0.1'),
    SUPERVISOR_PORT: z.coerce.number().int().min(1).max(65_535).default(4490),
    SUPERVISOR_TOKEN: z.string().min(32),
    DATABASE_URL: postgresUrlSchema,
    INSTANCES_CONFIG: z.string().min(1),
    DSH_BIN: z.string().min(1).default('/usr/bin/dsh'),
    DSH_HOME: z.string().min(1),
    PLATFORM_URL: z.string().url(),
    RUNTIME_CREDENTIALS_DIR: z.string().min(1),
    INSTANCE_ENV_DIR: z.string().min(1),
    INSTANCE_LOG_DIR: z.string().min(1),
    WORKTREE_ROOT: z.string().min(1),
    /** Optional profile template cloned for a repository with no pinned mapping. */
    PROFILE_TEMPLATE_DIR: z.string().min(1).optional(),
    PROFILE_PREFIX: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/)
      .default('m5'),
    MAX_ONLINE: z.coerce.number().int().min(1).max(8).default(2),
    /** Review inspection: bounded worktree diff and the fixed check commands. */
    REVIEW_DIFF_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(4096)
      .max(8 * 1024 * 1024)
      .default(512 * 1024),
    REVIEW_MAX_FILES: z.coerce.number().int().min(1).max(5000).default(400),
    REVIEW_CHECK_COMMANDS: z
      .string()
      .default('["pnpm check"]')
      .refine((value) => {
        try {
          return repositoryCheckCommandsSchema.safeParse(JSON.parse(value)).success;
        } catch {
          return false;
        }
      }, 'must be a non-empty JSON array of 1-8 single-line command strings'),
    REVIEW_CHECK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3_600_000).default(900_000),
    /**
     * Total budget across every command in one check run. It is capped at 900s so
     * it always fits inside the platform's 960s HTTP client to the supervisor; a
     * repository cannot turn a long command list into a request that outlives it.
     */
    REVIEW_CHECK_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(900_000).default(900_000),
    /**
     * Review checks run as this separate, unprivileged identity. The supervisor
     * itself is unprivileged with `NoNewPrivileges=yes`, so it can only switch
     * through the unit's bounded CAP_SETUID/CAP_SETGID and `setpriv`. All three
     * values are required together; production refuses to run checks without
     * them instead of silently using the supervisor's own uid.
     */
    REVIEW_CHECK_UID: z.coerce.number().int().min(1).optional(),
    REVIEW_CHECK_GID: z.coerce.number().int().min(1).optional(),
    REVIEW_CHECK_HOME: z.string().min(1).optional(),
    REVIEW_CHECK_SETPRIV: z.string().min(1).default('/usr/bin/setpriv'),
    /**
     * Budget for preparing one repository's reusable Git copy. It covers the
     * whole clone/update, not one task; the copy is verified and only then used
     * by task workspaces, so a failure here is retryable at repository level.
     */
    REPO_PREPARE_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(900_000),

    /** Aggregate memory policy, in MiB unless noted. These are one system-wide budget. */
    MEMORY_TARGET_MB: z.coerce.number().int().min(256).default(4096),
    MEMORY_BUDGET_MB: z.coerce.number().int().min(512).default(6144),
    MEMORY_HARD_LIMIT_MB: z.coerce.number().int().min(512).default(8192),
    MEMORY_RESERVE_MB: z.coerce.number().int().min(0).default(1024),
    MEMORY_HYSTERESIS_MB: z.coerce.number().int().min(0).default(256),
    INSTANCE_MEMORY_MAX_MB: z.coerce.number().int().min(256).default(3072),
    INSTANCE_MEMORY_HIGH_MB: z.coerce.number().int().min(128).default(2560),
    MEMORY_PRESSURE_AVG10: z.coerce.number().min(0).max(100).default(10),
    /** Optional cgroups whose memory belongs to the system aggregate (read-only). */
    PLATFORM_CGROUP: z.string().min(1).optional(),
    POSTGRES_CGROUP: z.string().min(1).optional(),
    /** The single systemd slice with an enforceable MemoryMax for the whole system. */
    AGGREGATE_CGROUP: z.string().min(1).optional(),
    RESOURCE_SAMPLE_INTERVAL_MS: z.coerce.number().int().min(1000).max(600_000).default(15_000),
    MAX_START_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
    TICK_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(2000),
    START_TIMEOUT_MS: z.coerce.number().int().min(5000).max(600_000).default(120_000),
    STOP_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(30_000),
    EXECUTOR_MODEL: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+$/)
      .default('commandcode/deepseek/deepseek-v4.1-flash'),
    EXECUTOR_REASONING_EFFORT: z.string().min(1).optional(),
    GITHUB_CLI: z.string().min(1).default('/root/.local/bin/gh-agent'),
    /**
     * Shared/team repositories use the GitHub App broker instead of the personal
     * gh-agent. All three are required before such an instance may start; a
     * missing socket blocks publishing rather than falling back to personal
     * credentials.
     */
    GITHUB_APP_BROKER_SOCKET: z.string().min(1).optional(),
    GITHUB_APP_BROKER_TOKENS_FILE: z.string().min(1).optional(),
    GITHUB_APP_RUNTIME_HELPER: z.string().min(1).optional(),
    /** Broker uid/gid own the mapping file; supervisor writes it atomically. */
    GITHUB_APP_BROKER_UID: z.coerce.number().int().nonnegative().optional(),
    GITHUB_APP_BROKER_GID: z.coerce.number().int().nonnegative().optional(),
    /**
     * The supervisor's `gh-agent` config directory, copied into every runtime
     * home. Defaults to `<dirname(DSH_HOME)>/.config/gh-agent`; an explicit
     * value lets an isolated test deployment use a separate credential store
     * instead of the shared supervisor home.
     */
    GITHUB_CONFIG_DIR: z.string().min(1).optional(),
    GITHUB_ALLOWED_USERS: z.string().min(1).default('sutrasky'),
    GITHUB_ACCOUNT: z.string().min(1).default('Bouyer12'),
    GITHUB_COMMIT_EMAIL: z.string().email().default('202233540+Bouyer12@users.noreply.github.com'),
  })
  .superRefine((value, context) => {
    if (value.REVIEW_CHECK_TIMEOUT_MS > value.REVIEW_CHECK_TOTAL_TIMEOUT_MS) {
      context.addIssue({
        code: 'custom',
        path: ['REVIEW_CHECK_TIMEOUT_MS'],
        message: 'must not exceed REVIEW_CHECK_TOTAL_TIMEOUT_MS',
      });
    }
  });

export interface PinnedInstance {
  repository: string;
  profile: string;
  dshPort: number;
  bridgePort: number;
  runtimeUid?: number;
  runtimeGid?: number;
  runtimeHome?: string;
  checkUid?: number;
  checkGid?: number;
  checkHome?: string;
}

export interface SupervisorConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  host: string;
  port: number;
  token: string;
  databaseUrl: string;
  instancesConfigPath: string;
  pinned: Map<string, PinnedInstance>;
  portRange: { start: number; end: number };
  dshBin: string;
  dshHome: string;
  platformUrl: string;
  credentialsDir: string;
  instanceEnvDir: string;
  logDir: string;
  worktreeRoot: string;
  profileTemplateDir?: string;
  profilePrefix: string;
  maxOnline: number;
  memoryTargetMb: number;
  memoryBudgetMb: number;
  memoryHardLimitMb: number;
  memoryReserveMb: number;
  memoryHysteresisMb: number;
  instanceMemoryMaxMb: number;
  instanceMemoryHighMb: number;
  memoryPressureAvg10: number;
  platformCgroup?: string;
  postgresCgroup?: string;
  aggregateCgroup?: string;
  resourceSampleIntervalMs: number;
  maxStartAttempts: number;
  tickIntervalMs: number;
  startTimeoutMs: number;
  stopTimeoutMs: number;
  executorModel: string;
  executorReasoningEffort?: string;
  githubCli: string;
  githubAppBrokerSocket?: string;
  githubAppBrokerTokensFile?: string;
  githubAppRuntimeHelper?: string;
  githubAppBrokerUid?: number;
  githubAppBrokerGid?: number;
  githubConfigDir?: string;
  githubAllowedUsers: string[];
  githubAccount: string;
  githubCommitEmail: string;
  reviewDiffMaxBytes: number;
  reviewMaxFiles: number;
  reviewCheckCommands: string[];
  reviewCheckTimeoutMs: number;
  reviewCheckTotalTimeoutMs: number;
  reviewCheckUid?: number;
  reviewCheckGid?: number;
  reviewCheckHome?: string;
  reviewCheckSetpriv: string;
  repoPrepareTimeoutMs: number;
}

export function loadSupervisorConfig(
  env: Record<string, string | undefined> = process.env,
): SupervisorConfig {
  const parsed = environmentSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid supervisor configuration: ${details}`);
  }
  const data = parsed.data;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(data.INSTANCES_CONFIG, 'utf8'));
  } catch (error) {
    throw new Error(
      `Cannot read INSTANCES_CONFIG ${data.INSTANCES_CONFIG}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const file = instancesFileSchema.parse(raw);
  const pinned = new Map<string, PinnedInstance>();
  for (const instance of file.instances) {
    if (pinned.has(instance.repository)) {
      throw new Error(`INSTANCES_CONFIG repeats repository ${instance.repository}`);
    }
    if (instance.dshPort === instance.bridgePort) {
      throw new Error(`INSTANCES_CONFIG uses the same port twice for ${instance.repository}`);
    }
    pinned.set(instance.repository, instance);
  }
  if (file.portRange.start >= file.portRange.end) {
    throw new Error('INSTANCES_CONFIG portRange.start must be below portRange.end');
  }
  const checkIdentityParts = [
    data.REVIEW_CHECK_UID,
    data.REVIEW_CHECK_GID,
    data.REVIEW_CHECK_HOME,
  ].filter((value) => value !== undefined).length;
  if (checkIdentityParts !== 0 && checkIdentityParts !== 3) {
    throw new Error(
      'REVIEW_CHECK_UID, REVIEW_CHECK_GID and REVIEW_CHECK_HOME must be set together',
    );
  }
  if (data.REVIEW_CHECK_HOME && !isAbsolute(data.REVIEW_CHECK_HOME)) {
    throw new Error('REVIEW_CHECK_HOME must be an absolute path');
  }
  return {
    nodeEnv: data.NODE_ENV,
    logLevel: data.LOG_LEVEL,
    host: data.SUPERVISOR_HOST,
    port: data.SUPERVISOR_PORT,
    token: data.SUPERVISOR_TOKEN,
    databaseUrl: data.DATABASE_URL,
    instancesConfigPath: resolve(data.INSTANCES_CONFIG),
    pinned,
    portRange: file.portRange,
    dshBin: data.DSH_BIN,
    dshHome: resolve(data.DSH_HOME),
    platformUrl: data.PLATFORM_URL.replace(/\/+$/, ''),
    credentialsDir: resolve(data.RUNTIME_CREDENTIALS_DIR),
    instanceEnvDir: resolve(data.INSTANCE_ENV_DIR),
    logDir: resolve(data.INSTANCE_LOG_DIR),
    worktreeRoot: resolve(data.WORKTREE_ROOT),
    ...(data.PROFILE_TEMPLATE_DIR
      ? { profileTemplateDir: resolve(data.PROFILE_TEMPLATE_DIR) }
      : {}),
    profilePrefix: data.PROFILE_PREFIX,
    maxOnline: data.MAX_ONLINE,
    memoryTargetMb: data.MEMORY_TARGET_MB,
    memoryBudgetMb: data.MEMORY_BUDGET_MB,
    memoryHardLimitMb: data.MEMORY_HARD_LIMIT_MB,
    memoryReserveMb: data.MEMORY_RESERVE_MB,
    memoryHysteresisMb: data.MEMORY_HYSTERESIS_MB,
    instanceMemoryMaxMb: data.INSTANCE_MEMORY_MAX_MB,
    instanceMemoryHighMb: data.INSTANCE_MEMORY_HIGH_MB,
    memoryPressureAvg10: data.MEMORY_PRESSURE_AVG10,
    ...(data.PLATFORM_CGROUP ? { platformCgroup: resolve(data.PLATFORM_CGROUP) } : {}),
    ...(data.POSTGRES_CGROUP ? { postgresCgroup: resolve(data.POSTGRES_CGROUP) } : {}),
    ...(data.AGGREGATE_CGROUP ? { aggregateCgroup: resolve(data.AGGREGATE_CGROUP) } : {}),
    resourceSampleIntervalMs: data.RESOURCE_SAMPLE_INTERVAL_MS,
    maxStartAttempts: data.MAX_START_ATTEMPTS,
    tickIntervalMs: data.TICK_INTERVAL_MS,
    startTimeoutMs: data.START_TIMEOUT_MS,
    stopTimeoutMs: data.STOP_TIMEOUT_MS,
    reviewDiffMaxBytes: data.REVIEW_DIFF_MAX_BYTES,
    reviewMaxFiles: data.REVIEW_MAX_FILES,
    reviewCheckCommands: repositoryCheckCommandsSchema.parse(
      JSON.parse(data.REVIEW_CHECK_COMMANDS),
    ),
    reviewCheckTimeoutMs: data.REVIEW_CHECK_TIMEOUT_MS,
    reviewCheckTotalTimeoutMs: data.REVIEW_CHECK_TOTAL_TIMEOUT_MS,
    ...(data.REVIEW_CHECK_UID !== undefined && data.REVIEW_CHECK_GID !== undefined
      ? {
          reviewCheckUid: data.REVIEW_CHECK_UID,
          reviewCheckGid: data.REVIEW_CHECK_GID,
          reviewCheckHome: resolve(data.REVIEW_CHECK_HOME!),
        }
      : {}),
    reviewCheckSetpriv: data.REVIEW_CHECK_SETPRIV,
    repoPrepareTimeoutMs: data.REPO_PREPARE_TIMEOUT_MS,
    executorModel: data.EXECUTOR_MODEL,
    ...(data.EXECUTOR_REASONING_EFFORT
      ? { executorReasoningEffort: data.EXECUTOR_REASONING_EFFORT }
      : {}),
    githubCli: data.GITHUB_CLI,
    ...(data.GITHUB_APP_BROKER_SOCKET
      ? { githubAppBrokerSocket: resolve(data.GITHUB_APP_BROKER_SOCKET) }
      : {}),
    ...(data.GITHUB_APP_BROKER_TOKENS_FILE
      ? { githubAppBrokerTokensFile: resolve(data.GITHUB_APP_BROKER_TOKENS_FILE) }
      : {}),
    ...(data.GITHUB_APP_RUNTIME_HELPER
      ? { githubAppRuntimeHelper: resolve(data.GITHUB_APP_RUNTIME_HELPER) }
      : {}),
    ...(data.GITHUB_APP_BROKER_UID !== undefined
      ? { githubAppBrokerUid: data.GITHUB_APP_BROKER_UID }
      : {}),
    ...(data.GITHUB_APP_BROKER_GID !== undefined
      ? { githubAppBrokerGid: data.GITHUB_APP_BROKER_GID }
      : {}),
    ...(data.GITHUB_CONFIG_DIR ? { githubConfigDir: resolve(data.GITHUB_CONFIG_DIR) } : {}),
    githubAllowedUsers: data.GITHUB_ALLOWED_USERS.split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    githubAccount: data.GITHUB_ACCOUNT,
    githubCommitEmail: data.GITHUB_COMMIT_EMAIL,
  };
}
