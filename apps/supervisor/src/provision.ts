import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';

import type { SupervisorConfig } from './config';
import { needsSharedRuntime, type RepositoryRow, type SupervisorStore } from './store';
import { portFree } from './process';

export interface PreparedInstance {
  repository: RepositoryRow;
  profile: string;
  dshPort: number;
  bridgePort: number;
  envFile: string;
  credentialsFile: string;
  bridgeToken: string;
  callbackToken: string;
  /** True only when installProfile copied a new profile directory. */
  profileCreated: boolean;
  runtimeUid?: number;
  runtimeGid?: number;
  runtimeHome?: string;
  stateDir?: string;
  /** Effective GitHub CLI for this instance (broker wrapper for shared repos). */
  githubCli: string;
  checkUid?: number;
  checkGid?: number;
  checkHome?: string;
}

/**
 * Refuses a symbolic link anywhere on the path. A worker shares this process's
 * uid, so a replaced component must not be able to redirect a bootstrap write.
 */
function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1;
}

function assertNoSymlinkComponents(path: string): void {
  const absolute = resolve(path);
  let cursor: string = sep;
  for (const part of absolute.split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`Refusing to follow the symbolic link ${cursor}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * Creates or verifies a directory that holds instance credentials, the profile
 * or instance state: it must be a real directory owned by this process and
 * group/other must not be able to write it. The mode is repaired, never the
 * owner: a directory owned by another identity is refused rather than adopted.
 */
export function ensurePrivateDir(path: string): void {
  assertNoSymlinkComponents(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Refusing to use the symbolic link ${path}`);
  if (!stat.isDirectory()) throw new Error(`Not a directory: ${path}`);
  if (stat.uid !== currentUid()) {
    throw new Error(`Refusing to use ${path}: owned by uid ${stat.uid}, expected ${currentUid()}`);
  }
  chmodSync(path, 0o700);
}

/**
 * Writes one credential or profile file into a verified private directory,
 * atomically and without ever following a symbolic link at the target. The
 * temporary file is created with `wx` and renamed over the target, so a
 * partially written token can never become the live one.
 */
export function writePrivate(path: string, content: string): void {
  const directory = dirname(resolve(path));
  ensurePrivateDir(directory);
  const target = resolve(path);
  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink())
      throw new Error(`Refusing to write through the symbolic link ${target}`);
    if (!stat.isFile()) throw new Error(`Refusing to replace the non-file ${target}`);
    if (stat.uid !== currentUid()) {
      throw new Error(`Refusing to replace ${target}: owned by uid ${stat.uid}`);
    }
  }
  const temporary = join(
    directory,
    `.${target.split(sep).at(-1)}.tmp-${process.pid}-${Date.now()}`,
  );
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, target);
    chmodSync(target, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The rename already consumed the temporary file.
    }
    throw error;
  }
}

/** Existence check that uses lstat, not access(2): DAC_OVERRIDE does not satisfy access(2). */
export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Chown a tree without following symlinks; symlinked shared assets stay shared. */
export function chownTree(path: string, uid: number, gid: number): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    lchownSync(path, uid, gid);
    return;
  }
  chownSync(path, uid, gid);
  if (!stat.isDirectory()) return;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    chownTree(join(path, entry.name), uid, gid);
  }
}

/**
 * Build a per-repository DSH home. The runtime gets its own .env, credentials,
 * sessions and caches, and can only traverse its own profile/state directories.
 * The shared dshHome remains the supervisor's control-plane root; parents are
 * made traverse-only and the per-profile entries are owned by the runtime uid.
 *
 * Every profile gets a home, including dynamically allocated profiles with no
 * pinned runtime identity. Without one, HOME/DSH_HOME fall back to the shared
 * supervisor home, where the runtime cannot read `.config/gh-agent`; the GitHub
 * account check then fails and the instance stops before it comes online.
 */
function prepareRuntimeIdentity(
  config: SupervisorConfig,
  profile: string,
  profileDir: string,
  pinned: { runtimeUid?: number; runtimeGid?: number; runtimeHome?: string } | undefined,
  shared: boolean,
): { runtimeUid?: number; runtimeGid?: number; runtimeHome: string; stateDir: string } {
  const uid = pinned?.runtimeUid;
  const gid = pinned?.runtimeGid;
  // A pinned profile runs as its own low-privilege identity. A dynamically
  // allocated profile keeps the supervisor identity but still gets an isolated
  // home, which is the boundary the deployment configured for it.
  const privileged = uid !== undefined && gid !== undefined;
  const home = pinned?.runtimeHome ?? join(config.dshHome, 'homes', profile);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  if (privileged) chownSync(home, uid, gid);

  for (const name of ['.env', '.credentials.yaml', '.anonymous-user-id']) {
    const source = join(config.dshHome, name);
    if (!pathExists(source)) continue;
    const target = join(home, name);
    // The runtime copies are read-only. Replacing a previous copy therefore
    // needs the write permission of an already-owned 0400 file removed first.
    rmSync(target, { force: true });
    cpSync(source, target);
    chmodSync(target, 0o400);
    if (privileged) chownSync(target, uid, gid);
  }

  const configDir = join(home, '.config');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  if (privileged) chownSync(configDir, uid, gid);
  const ghTarget = join(configDir, 'gh-agent');
  const brokerClientDir = join(configDir, 'moyu-broker');
  if (shared) {
    // A shared repository must never inherit the personal gh-agent store, even
    // when it still exists in the supervisor home or a previous runtime home.
    rmSync(ghTarget, { recursive: true, force: true });
  } else {
    // Remove any previous shared broker client file when preparing a personal repo.
    rmSync(brokerClientDir, { recursive: true, force: true });
    // `gh-agent` resolves its credentials from `$HOME/.config/gh-agent` (or an
    // explicit GH_CONFIG_DIR). Personal repositories keep their own copy so the
    // managed GitHub account check works there.
    const ghSource = config.githubConfigDir ?? join(dirname(config.dshHome), '.config', 'gh-agent');
    if (!pathExists(ghSource)) {
      throw new Error(
        `The GitHub CLI configuration is missing at ${ghSource}; the runtime home cannot be prepared. Configure GITHUB_CONFIG_DIR or install the agent account credentials.`,
      );
    }
    rmSync(ghTarget, { recursive: true, force: true });
    cpSync(ghSource, ghTarget, { recursive: true });
    if (privileged) chownTree(configDir, uid, gid);
    chmodSync(ghTarget, 0o700);
  }

  // `dsh --profile <name>` resolves the profile under `$DSH_HOME/profiles`.
  // The isolated home is a sibling of the shared profile root, so point the
  // profile lookup at the supervisor-owned tree instead of copying profiles.
  const profilesLink = join(home, 'profiles');
  if (!pathExists(profilesLink) && pathExists(join(config.dshHome, 'profiles'))) {
    symlinkSync(join(config.dshHome, 'profiles'), profilesLink, 'dir');
  }

  // Git/SSH material is per runtime home too. The shared config uses an
  // absolute IdentityFile path; rewrite it to the isolated copy so the runtime
  // can authenticate without read access to the supervisor home.
  const sshSource = join(dirname(config.dshHome), '.ssh');
  if (shared) {
    // Do not carry personal SSH keys into a shared repository: git must use
    // the broker-issued HTTPS credential, not an ambient SSH identity.
    rmSync(join(home, '.ssh'), { recursive: true, force: true });
  } else if (pathExists(sshSource)) {
    const sshTarget = join(home, '.ssh');
    rmSync(sshTarget, { recursive: true, force: true });
    cpSync(sshSource, sshTarget, { recursive: true });
    const sshConfig = join(sshTarget, 'config');
    if (pathExists(sshConfig)) {
      const rewritten = readFileSync(sshConfig, 'utf8').replaceAll(
        join(sshSource, 'id_ed25519'),
        join(sshTarget, 'id_ed25519'),
      );
      writeFileSync(sshConfig, rewritten, { mode: 0o600 });
    }
    if (privileged) chownTree(sshTarget, uid, gid);
    chmodSync(sshTarget, 0o700);
    for (const entry of readdirSync(sshTarget, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      chmodSync(join(sshTarget, entry.name), entry.name === 'known_hosts' ? 0o644 : 0o600);
    }
  }

  // The DSH state root is per repository too. It must be writable by the
  // runtime so proper-lockfile can create <stateDir>.lock without giving the
  // runtime write access to the shared state parent.
  const privateState = join(home, 'state');
  // Profiles provisioned before per-repository state used a symlink to the
  // shared state root. Remove that symlink before creating the isolated dir,
  // otherwise mkdir/chmod would follow it and modify the shared parent.
  if (pathExists(privateState) && lstatSync(privateState).isSymbolicLink()) {
    rmSync(privateState, { force: true });
  }
  mkdirSync(privateState, { recursive: true, mode: 0o700 });
  chmodSync(privateState, 0o700);
  if (privileged) chownSync(privateState, uid, gid);
  const stateDir = join(privateState, profile);
  const sharedState = join(config.dshHome, 'state', profile);
  if (!pathExists(stateDir)) {
    if (pathExists(sharedState)) {
      cpSync(sharedState, stateDir, { recursive: true });
    } else {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    }
  }
  if (privileged) chownTree(stateDir, uid, gid);
  chmodSync(stateDir, 0o700);
  rmSync(stateDir + '.lock', { recursive: true, force: true });

  // Keep the existing per-profile state for continuity, but point the profile
  // patch at the isolated copy. The shared state directory remains the
  // supervisor-controlled fallback for unpinned instances.
  const patchPath = join(profileDir, 'cordis.patch.yml');
  if (pathExists(patchPath)) {
    const patch = readFileSync(patchPath, 'utf8');
    const next = patch.replace(/^(\s*stateDir:\s*).+$/m, '$1' + stateDir);
    if (next !== patch) writePrivate(patchPath, next);
  }

  for (const privateDir of ['sessions', 'storages', 'logs', 'tmp', 'cache']) {
    const path = join(home, privateDir);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
    if (privileged) chownSync(path, uid, gid);
  }

  // The runtime must be able to enter its own 0700 profile/state directories,
  // but not list or enter another repository's directories.
  if (privileged) {
    chownTree(profileDir, uid, gid);
    chmodSync(profileDir, 0o700);
  }

  return {
    ...(privileged ? { runtimeUid: uid, runtimeGid: gid } : {}),
    runtimeHome: home,
    stateDir,
  };
}

/** The managed instance environment written under `INSTANCE_ENV_DIR`. */
export function instanceEnvironment(input: {
  platformUrl: string;
  platformToken: string;
  bridgeToken: string;
  bridgePort: number;
  extraEnv?: Record<string, string>;
}): string {
  return [
    `MOYU_PLATFORM_URL=${input.platformUrl}`,
    `MOYU_PLATFORM_TOKEN=${input.platformToken}`,
    `MOYU_BRIDGE_TOKEN=${input.bridgeToken}`,
    'MOYU_BRIDGE_HOST=127.0.0.1',
    `MOYU_BRIDGE_PORT=${input.bridgePort}`,
    // Managed instances always enforce execution admission; the capability
    // is advertised only when this flag is on.
    'MOYU_REQUIRE_ADMISSION=1',
    ...(input.extraEnv
      ? Object.entries(input.extraEnv)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, value]) => `${key}=${value}`)
      : []),
    // Test-only: an isolated acceptance stack may shorten the runtime's launch-stop bound to reach the
    // `timed-out` branch deterministically. The supervisor never sets this itself and production leaves it unset.
    ...(process.env.MOYU_TEST_HOOKS === '1'
      ? [
          'MOYU_TEST_HOOKS=1',
          `MOYU_TEST_PAUSE_LAUNCH_MS=${
            /^[0-9]+$/.test(process.env.MOYU_TEST_PAUSE_LAUNCH_MS ?? '')
              ? (process.env.MOYU_TEST_PAUSE_LAUNCH_MS as string)
              : '10000'
          }`,
          ...(/^[0-9]+$/.test(process.env.MOYU_TEST_LAUNCH_DELAY_MS ?? '')
            ? [`MOYU_TEST_LAUNCH_DELAY_MS=${process.env.MOYU_TEST_LAUNCH_DELAY_MS as string}`]
            : []),
        ]
      : []),
    '',
  ].join('\n');
}

export function parseEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) throw new Error(`Malformed instance env line in ${path}`);
    values[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return values;
}

/**
 * The exact environment a runtime starts with. Exported so tests cover the
 * launched environment (HOME/DSH_HOME and the per-home caches) instead of only
 * the returned provision metadata.
 */
export function instanceProcessEnvironment(
  prepared: PreparedInstance,
  config: SupervisorConfig,
  base: Record<string, string>,
): Record<string, string> {
  const runtimeHome = prepared.runtimeHome ?? config.dshHome;
  return {
    ...base,
    HOME: runtimeHome,
    DSH_HOME: runtimeHome,
    ...parseEnvFile(prepared.envFile),
    ...(prepared.runtimeHome
      ? {
          TMPDIR: join(runtimeHome, 'tmp'),
          XDG_CACHE_HOME: join(runtimeHome, 'cache'),
        }
      : {}),
  };
}

/** Creates the group-shared worktree root used by both the runtime and the checks. */
function ensureSharedWorktreeRoot(config: SupervisorConfig): void {
  mkdirSync(config.worktreeRoot, { recursive: true, mode: 0o2775 });
  try {
    if (config.reviewCheckGid !== undefined)
      chownSync(config.worktreeRoot, -1, config.reviewCheckGid);
    chmodSync(config.worktreeRoot, 0o2775);
  } catch {
    // A root the supervisor cannot chgrp stays as created; the check identity then
    // refuses the run instead of silently using the supervisor's uid.
    chmodSync(config.worktreeRoot, 0o750);
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Allocates a fixed profile/port pair. A pinned mapping is the normal deployment
 * path; the sequential allocator only supports adding a repository on demand
 * from the same fixed template.
 */
async function allocate(
  config: SupervisorConfig,
  store: SupervisorStore,
  repository: RepositoryRow,
): Promise<{ profile: string; dshPort: number; bridgePort: number }> {
  const pinned = config.pinned?.get(repository.fullName);
  if (pinned) {
    return { profile: pinned.profile, dshPort: pinned.dshPort, bridgePort: pinned.bridgePort };
  }
  const existing = await store.getInstance(repository.id);
  if (existing?.profile && existing.port) {
    return {
      profile: existing.profile,
      dshPort: existing.port,
      bridgePort: existing.port + 1,
    };
  }
  if (!config.profileTemplateDir) {
    throw new Error(
      'No pinned instance mapping and no PROFILE_TEMPLATE_DIR; cannot prepare this repository',
    );
  }
  const instances = await store.listInstances();
  const used = new Set(
    instances.map((row) => row.profile).filter((value): value is string => !!value),
  );
  // A sleeping instance still owns its profile and both ports. Reserving only
  // the profile would allow another repository to take a port it still needs
  // (for example a swapped dsh/bridge pair) and overwrite its Source state.
  const usedPorts = new Set<number>();
  for (const row of instances) {
    if (row.port) usedPorts.add(row.port);
    if (row.bridgePort) usedPorts.add(row.bridgePort);
  }
  for (const instance of config.pinned.values()) {
    used.add(instance.profile);
    usedPorts.add(instance.dshPort);
    usedPorts.add(instance.bridgePort);
  }
  const pairCount = Math.floor((config.portRange.end - config.portRange.start) / 2);
  for (let index = 0; index < pairCount; index += 1) {
    const profile = `${config.profilePrefix}-${index + 1}`;
    const dshPort = config.portRange.start + index * 2;
    const bridgePort = dshPort + 1;
    if (used.has(profile)) continue;
    if (usedPorts.has(dshPort) || usedPorts.has(bridgePort)) continue;
    if (!(await portFree(dshPort)) || !(await portFree(bridgePort))) continue;
    return { profile, dshPort, bridgePort };
  }
  throw new Error('No free supervisor profile/port pair in the configured range');
}

function installProfile(
  config: SupervisorConfig,
  profile: string,
  dshPort: number,
): { profileDir: string; created: boolean } {
  const profileDir = join(config.dshHome, 'profiles', profile);
  let created = false;
  if (!pathExists(profileDir)) {
    if (!config.profileTemplateDir || !pathExists(config.profileTemplateDir)) {
      throw new Error(`Profile ${profile} does not exist and the template is unavailable`);
    }
    cpSync(config.profileTemplateDir, profileDir, { recursive: true });
    created = true;
    const patchPath = join(profileDir, 'cordis.patch.yml');
    if (!pathExists(patchPath)) {
      rmSync(profileDir, { recursive: true, force: true });
      throw new Error(`Profile template has no cordis.patch.yml: ${config.profileTemplateDir}`);
    }
    const patch = readFileSync(patchPath, 'utf8')
      .replaceAll('__DSH_PORT__', String(dshPort))
      .replaceAll('__STATE_DIR__', join(config.dshHome, 'state', profile));
    writePrivate(patchPath, patch);
    chmodSync(profileDir, 0o700);
  }
  return { profileDir, created };
}

/**
 * Prepares the credential boundary and the profile for one repository. Idempotent:
 * a repeated add request reuses the same token file and profile, so a concurrent
 * wake cannot create a second instance or rotate a token under a running worker.
 */
export async function prepareInstance(
  config: SupervisorConfig,
  store: SupervisorStore,
  repositoryId: string,
): Promise<PreparedInstance> {
  const repository = await store.getRepository(repositoryId);
  if (!repository) throw new Error('Repository not found');

  ensurePrivateDir(config.credentialsDir);
  ensurePrivateDir(config.instanceEnvDir);
  ensurePrivateDir(config.logDir);
  // The worktree root is shared with the review check identity on purpose: the
  // check user has to traverse into a ticket directory to run the repository's
  // checks. `ensurePrivateDir` would force 0700 and silently lock it out.
  ensureSharedWorktreeRoot(config);

  const { profile, dshPort, bridgePort } = await allocate(config, store, repository);
  const { profileDir, created: profileCreated } = installProfile(config, profile, dshPort);
  const pinned = config.pinned?.get(repository.fullName);
  // An in-progress binding must already prepare the shared boundary; only the
  // platform's confirmation decides when members may actually use the row.
  const shared = needsSharedRuntime(repository);
  assertSharedRuntimeIdentity(config, repository, pinned);
  const identity = prepareRuntimeIdentity(config, profile, profileDir, pinned, shared);
  const sharedGithub = shared
    ? await prepareSharedGithubAccess(
        config,
        repository,
        identity.runtimeHome,
        identity.runtimeUid !== undefined && identity.runtimeGid !== undefined,
        identity.runtimeUid,
        identity.runtimeGid,
      )
    : null;
  if (!pathExists(join(profileDir, 'node_modules', 'dsh-superagent'))) {
    throw new Error(`Profile ${profile} has no dsh-superagent installation`);
  }

  const credentialsFile = join(config.credentialsDir, `${repository.id}.json`);
  const envFile = join(config.instanceEnvDir, `${repository.id}.env`);
  let credentials: { bridgeToken: string; callbackToken: string } | null = null;
  if (pathExists(credentialsFile)) {
    const parsed = JSON.parse(readFileSync(credentialsFile, 'utf8')) as {
      bridgeToken?: string;
      callbackToken?: string;
    };
    if (parsed.bridgeToken && parsed.callbackToken) {
      credentials = { bridgeToken: parsed.bridgeToken, callbackToken: parsed.callbackToken };
    }
  }
  if (!credentials) {
    credentials = {
      bridgeToken: randomBytes(32).toString('base64url'),
      callbackToken: randomBytes(32).toString('base64url'),
    };
  }

  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
  writePrivate(credentialsFile, `${JSON.stringify({ bridgeUrl, ...credentials }, null, 2)}\n`);
  writePrivate(
    envFile,
    instanceEnvironment({
      platformUrl: config.platformUrl,
      platformToken: credentials.callbackToken,
      bridgeToken: credentials.bridgeToken,
      bridgePort,
      ...(sharedGithub ? { extraEnv: sharedGithub.env } : {}),
    }),
  );

  await store.setBridgeBinding(repository.id, {
    bridgeUrl,
    credentialRef: `file:${repository.id}.json`,
    callbackTokenHash: sha256(credentials.callbackToken),
  });
  await store.createInstance(repository.id, 'sleeping', 'sleeping', 'never_started', {
    profile,
    port: dshPort,
    bridgePort,
  });
  await store.updateInstance(repository.id, {
    profile,
    port: dshPort,
    bridgePort,
    reasonCode: 'sleeping',
    reasonDetail: null,
    waitingFor: null,
  });

  return {
    repository,
    profile,
    dshPort,
    bridgePort,
    envFile,
    credentialsFile,
    ...credentials,
    profileCreated,
    ...identity,
    githubCli: sharedGithub?.githubCli ?? config.githubCli,
    ...(pinned?.checkUid !== undefined && pinned.checkGid !== undefined && pinned.checkHome
      ? { checkUid: pinned.checkUid, checkGid: pinned.checkGid, checkHome: pinned.checkHome }
      : {}),
  };
}

/** Performs the real broker handshake; a path that merely exists is not enough. */
export function requestBrokerToken(
  socketPath: string,
  clientToken: string,
  repository: string,
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const body = JSON.stringify({ repository });
    const req = httpRequest(
      {
        socketPath,
        path: '/token',
        method: 'POST',
        headers: {
          authorization: `Bearer ${clientToken}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
              token?: string;
              error?: string;
            };
            if (res.statusCode !== 200 || typeof parsed.token !== 'string') {
              reject(
                new Error(
                  `broker handshake failed (${res.statusCode}): ${parsed.error ?? 'no token'}`,
                ),
              );
              return;
            }
            resolvePromise(parsed.token);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('broker handshake timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

function assertSharedIdentity(
  config: SupervisorConfig,
  pinned: { runtimeUid?: number; runtimeGid?: number } | undefined,
): void {
  if (pinned?.runtimeUid === undefined || pinned.runtimeGid === undefined) {
    throw Object.assign(
      new Error(
        'Shared repositories require a pinned low-privilege runtimeUid/runtimeGid in the deployment instance inventory; refusing to start a shared runtime as the supervisor identity.',
      ),
      { statusCode: 409 },
    );
  }
  const supervisorUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (supervisorUid !== undefined && pinned.runtimeUid === supervisorUid) {
    throw Object.assign(
      new Error(
        'Shared runtime UID must differ from the Supervisor UID; refusing to run shared tasks with control-plane privileges.',
      ),
      { statusCode: 409 },
    );
  }
  if (pinned.runtimeUid === 0) {
    throw Object.assign(new Error('Shared runtime UID must not be root'), { statusCode: 409 });
  }
  if (config.githubAppBrokerUid === undefined) {
    throw Object.assign(
      new Error(
        'Shared repositories require GITHUB_APP_BROKER_UID so the broker signing key stays outside the runtime identity.',
      ),
      { statusCode: 409 },
    );
  }
  if (pinned.runtimeUid === config.githubAppBrokerUid) {
    throw Object.assign(
      new Error(
        'Shared runtime UID must differ from the GitHub App broker UID; refusing to share the signing-key owner.',
      ),
      { statusCode: 409 },
    );
  }
}

export function assertSharedRuntimeIdentity(
  config: SupervisorConfig,
  repository: RepositoryRow,
  pinned: { runtimeUid?: number; runtimeGid?: number } | undefined,
): void {
  if (!needsSharedRuntime(repository)) return;
  assertSharedIdentity(config, pinned);
}

interface SharedGithubAccess {
  githubCli: string;
  env: Record<string, string>;
}

/** The three broker paths are one boundary; a partial configuration is refused. */
function sharedBrokerBoundary(config: SupervisorConfig): {
  socket: string;
  tokensFile: string;
  helper: string;
} {
  const socket = config.githubAppBrokerSocket;
  const tokensFile = config.githubAppBrokerTokensFile;
  const helper = config.githubAppRuntimeHelper;
  if (!socket || !tokensFile || !helper) {
    throw new Error(
      'Shared repositories require GITHUB_APP_BROKER_SOCKET, GITHUB_APP_BROKER_TOKENS_FILE and GITHUB_APP_RUNTIME_HELPER; refusing to start with personal GitHub credentials.',
    );
  }
  return { socket, tokensFile, helper };
}

/** Path and mode checks for the configured broker boundary. */
function assertSharedBrokerPaths(boundary: { socket: string; helper: string }): void {
  if (!existsSync(boundary.socket) || !statSync(boundary.socket).isSocket()) {
    throw new Error(
      `The GitHub App broker socket is missing or not a socket at ${boundary.socket}; shared repository publishing is blocked until the broker is running.`,
    );
  }
  if (!existsSync(boundary.helper) || (lstatSync(boundary.helper).mode & 0o111) === 0) {
    throw new Error(
      `The GitHub App runtime helper is missing or not executable at ${boundary.helper}`,
    );
  }
}

/**
 * A socket path that still exists after the broker exited is indistinguishable
 * from a live one without connecting. Dial the socket so a stale file fails the
 * preflight instead of failing the later broker handshake.
 */
function probeBrokerSocket(socketPath: string, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const socket = connect({ path: socketPath });
    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolvePromise();
    };
    socket.setTimeout(timeoutMs, () =>
      settle(new Error(`broker socket did not accept a connection at ${socketPath}`)),
    );
    socket.once('error', (error: NodeJS.ErrnoException) =>
      settle(
        new Error(
          `The GitHub App broker is not accepting connections on ${socketPath}: ${error.code ?? error.message}`,
        ),
      ),
    );
    socket.once('connect', () => settle());
  });
}

/**
 * Read-only preflight for turning a running personal instance into a shared
 * one. The supervisor must run this before stopping that instance: a deployment
 * missing the broker identity, socket, a reachable broker or the helper would
 * otherwise take a working instance offline and only then report the error.
 */
export async function assertSharedSwitchPreflight(
  config: SupervisorConfig,
  repository: RepositoryRow,
  pinned: { runtimeUid?: number; runtimeGid?: number } | undefined,
  options: { assumeShared?: boolean } = {},
): Promise<void> {
  // The platform preflights before it records the binding, so the row is still
  // personal at that moment; `assumeShared` validates the target configuration.
  if (!options.assumeShared && !needsSharedRuntime(repository)) return;
  try {
    assertSharedIdentity(config, pinned);
    const boundary = sharedBrokerBoundary(config);
    assertSharedBrokerPaths(boundary);
    await probeBrokerSocket(boundary.socket);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(message), {
      statusCode: 409,
      code: 'shared_binding_preflight_failed',
    });
  }
}

/**
 * Selects the GitHub App broker for a shared repository. The signing key stays
 * with the broker; this function only provisions a per-instance client token,
 * the gh/git helper links, and the environment that makes git and gh use them.
 * Throwing here aborts preparation, so a shared repository cannot start with
 * personal credentials or without a reachable broker.
 */
async function prepareSharedGithubAccess(
  config: SupervisorConfig,
  repository: RepositoryRow,
  home: string,
  privileged: boolean,
  uid?: number,
  gid?: number,
): Promise<SharedGithubAccess> {
  const { socket, tokensFile, helper } = sharedBrokerBoundary(config);
  assertSharedBrokerPaths({ socket, helper });
  // The same stale-socket case must not pass preparation either; the token
  // handshake below would otherwise be the first failure after a stop.
  await probeBrokerSocket(socket);

  const binDir = join(home, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  chmodSync(binDir, 0o700);
  if (privileged) chownSync(binDir, uid!, gid!);
  for (const name of ['gh', 'git-credential-moyu-app']) {
    const target = join(binDir, name);
    rmSync(target, { force: true });
    symlinkSync(resolve(helper), target, 'file');
  }
  if (privileged) chownTree(binDir, uid!, gid!);
  chmodSync(binDir, 0o700);

  // Keep any direct `gh` invocation from reading a copied personal store; the
  // wrapper itself also creates an empty per-process config.
  const emptyConfig = join(home, '.config', 'gh-empty');
  mkdirSync(emptyConfig, { recursive: true, mode: 0o700 });
  chmodSync(emptyConfig, 0o700);
  if (privileged) chownTree(emptyConfig, uid!, gid!);

  // A regular prepare may run while this instance is online. Rotating the
  // client token would leave the running process holding a revoked credential,
  // so keep the current token whenever the broker still accepts it.
  const envFile = join(config.instanceEnvDir, `${repository.id}.env`);
  let token: string | null = null;
  if (pathExists(envFile)) {
    const previous = parseEnvFile(envFile);
    const candidate = previous.MOYU_GITHUB_BROKER_TOKEN;
    if (candidate) {
      try {
        await requestBrokerToken(socket, candidate, repository.fullName);
        token = candidate;
      } catch {
        // The broker no longer accepts it; mint a fresh client token below.
      }
    }
  }
  token ??= randomBytes(32).toString('hex');
  let tokens: Record<string, string> = {};
  if (existsSync(tokensFile)) {
    const parsed = JSON.parse(readFileSync(tokensFile, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`The GitHub App broker token file is malformed: ${tokensFile}`);
    }
    tokens = parsed as Record<string, string>;
  }
  for (const [existing, repo] of Object.entries(tokens)) {
    if (repo === repository.fullName) delete tokens[existing];
  }
  tokens[token] = repository.fullName;
  mkdirSync(dirname(tokensFile), { recursive: true, mode: 0o750 });
  const temporary = `${tokensFile}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o640 });
  if (config.githubAppBrokerUid !== undefined || config.githubAppBrokerGid !== undefined) {
    chownSync(temporary, config.githubAppBrokerUid ?? -1, config.githubAppBrokerGid ?? -1);
  }
  renameSync(temporary, tokensFile);
  chmodSync(tokensFile, 0o640);
  if (config.githubAppBrokerUid !== undefined || config.githubAppBrokerGid !== undefined) {
    chownSync(tokensFile, config.githubAppBrokerUid ?? -1, config.githubAppBrokerGid ?? -1);
  }

  // Do not expose the repository to the broker until a real request works.
  await requestBrokerToken(socket, token, repository.fullName);

  // DSH's worker subprocess runtime strips credential-shaped env vars such as
  // MOYU_GITHUB_BROKER_TOKEN when spawning CLIs/probes. Persist the per-instance
  // broker client config in a 0600 runtime-owned file (never the App signing key)
  // so `gh` and `git` inside workers still reach the broker while `/proc/<pid>/environ`
  // keeps the same values for Supervisor's runtime probe.
  const brokerClientDir = join(home, '.config', 'moyu-broker');
  mkdirSync(brokerClientDir, { recursive: true, mode: 0o700 });
  chmodSync(brokerClientDir, 0o700);
  const clientFile = join(brokerClientDir, 'client.json');
  const clientTmp = `${clientFile}.${process.pid}.tmp`;
  writeFileSync(
    clientTmp,
    `${JSON.stringify({ socket, token, repository: repository.fullName }, null, 2)}\n`,
    { mode: 0o600 },
  );
  if (privileged) chownSync(clientTmp, uid!, gid!);
  renameSync(clientTmp, clientFile);
  chmodSync(clientFile, 0o600);
  if (privileged) chownTree(brokerClientDir, uid!, gid!);

  return {
    githubCli: join(binDir, 'gh'),
    env: {
      MOYU_GITHUB_BROKER_SOCKET: socket,
      MOYU_GITHUB_BROKER_TOKEN: token,
      MOYU_GITHUB_REPOSITORY: repository.fullName,
      GH_CONFIG_DIR: emptyConfig,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
      GIT_CONFIG_VALUE_1: join(binDir, 'git-credential-moyu-app'),
    },
  };
}

export function instanceLogPath(config: SupervisorConfig, profile: string): string {
  return join(config.logDir, `${profile}.log`);
}
