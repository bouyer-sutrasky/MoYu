import { execFile } from 'node:child_process';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

import type { ApiConfig } from '../config';

const execFileAsync = promisify(execFile);

/** The hidden marker that makes a lost create response recoverable: the next
 * attempt finds the Issue GitHub already created instead of opening a second. */
export function publishMarker(operationId: string): string {
  return `<!-- moyu-publish:${operationId} -->`;
}

/** Removes any publish marker a member may have pasted into the snapshot body. */
export function sanitizeIssueBody(body: string): string {
  return body.replaceAll('<!-- moyu-publish:', '<!-- moyu-publish-removed:');
}

export interface GitHubIssue {
  id: number;
  number: number;
  url: string;
  authorLogin: string | null;
  authorId: number | null;
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  url: string;
  /** `merged` is derived from GitHub's merged_at, not from the state string. */
  state: 'open' | 'merged' | 'closed';
  headSha: string;
  authorLogin: string | null;
  authorId: number | null;
}

export interface CreateIssueInput {
  fullName: string;
  title: string;
  body: string;
  operationId: string;
}

/**
 * The GitHub identity used to publish. App mode uses an installation token of
 * the App bound to the target repository (the Issue author is `<app>[bot]`);
 * CLI mode uses the deployment's dedicated account, which is explicitly not an
 * App installation and must not be described as one.
 */
export interface GitHubPublisher {
  readonly kind: 'app' | 'cli';
  /** Human-readable identity label for logs and stored bot identity fallback. */
  readonly label: string;
  createIssue(input: CreateIssueInput): Promise<GitHubIssue>;
  /** Finds the Issue a previous uncertain attempt created, if any. */
  findIssueByMarker(fullName: string, operationId: string): Promise<GitHubIssue | null>;
  getPullRequest(fullName: string, number: number): Promise<GitHubPullRequest>;
}

export class GitHubPublishError extends Error {
  constructor(
    message: string,
    readonly options: { status: number | null; retryable: boolean },
  ) {
    super(message);
    this.name = 'GitHubPublishError';
  }
}

function parseIssue(row: Record<string, unknown>): GitHubIssue {
  const user = row.user as { login?: unknown; id?: unknown } | undefined;
  const number = Number(row.number);
  const id = Number(row.id);
  const url = typeof row.html_url === 'string' ? row.html_url : null;
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(number) || number <= 0 || !url) {
    throw new GitHubPublishError('GitHub returned an Issue without a numeric identity', {
      status: null,
      retryable: false,
    });
  }
  return {
    id,
    number,
    url,
    authorLogin: typeof user?.login === 'string' ? user.login : null,
    authorId: Number.isSafeInteger(Number(user?.id)) ? Number(user?.id) : null,
  };
}

function parsePullRequest(row: Record<string, unknown>): GitHubPullRequest {
  const user = row.user as { login?: unknown; id?: unknown } | undefined;
  const number = Number(row.number);
  const id = Number(row.id);
  const url = typeof row.html_url === 'string' ? row.html_url : null;
  const head = row.head as { sha?: unknown } | undefined;
  const headSha = typeof head?.sha === 'string' ? head.sha : '';
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(number) || number <= 0 || !url) {
    throw new GitHubPublishError('GitHub returned a pull request without a numeric identity', {
      status: null,
      retryable: false,
    });
  }
  if (!headSha) {
    throw new GitHubPublishError('GitHub returned a pull request without its head SHA', {
      status: null,
      retryable: false,
    });
  }
  const merged = row.merged_at != null || row.merged === true;
  const state = merged ? 'merged' : row.state === 'open' ? 'open' : 'closed';
  return {
    id,
    number,
    url,
    state,
    headSha,
    authorLogin: typeof user?.login === 'string' ? user.login : null,
    authorId: Number.isSafeInteger(Number(user?.id)) ? Number(user?.id) : null,
  };
}

interface GhError extends Error {
  stderr?: string;
  code?: string | number;
  killed?: boolean;
  signal?: string;
}

function classifyCliError(error: unknown): GitHubPublishError {
  const candidate = error as GhError;
  const stderr = typeof candidate.stderr === 'string' ? candidate.stderr : '';
  if (candidate.code === 'ENOENT') {
    return new GitHubPublishError(
      'GitHub publish is not configured: the dedicated gh CLI was not found; the request was not sent',
      { status: null, retryable: false },
    );
  }
  const timedOut = candidate.killed === true || candidate.signal === 'SIGTERM';
  if (timedOut) {
    return new GitHubPublishError('GitHub did not answer in time; the result is unconfirmed', {
      status: null,
      retryable: true,
    });
  }
  const statusMatch = /\b(401|403|404|409|422|429|5\d\d)\b/.exec(stderr);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const retryable = status === null || status === 429 || (status !== null && status >= 500);
  const detail =
    status === 403
      ? 'the publishing identity is not allowed to do this'
      : status === 404
        ? 'the repository or object is not visible to the publishing identity'
        : status === 422
          ? 'GitHub rejected the Issue content'
          : status === 401
            ? 'the publishing identity is not authenticated'
            : 'GitHub is unavailable or returned an unreadable answer';
  return new GitHubPublishError(
    `GitHub publish failed: ${detail}${status ? ` (HTTP ${status})` : ''}`,
    { status, retryable },
  );
}

/**
 * Publishes through the deployment's dedicated `gh` account. This is the
 * fallback when no GitHub App installation is configured; the account owns the
 * Issue it creates, so callers must record it as `cli` rather than a bot.
 */
class CliGitHubPublisher implements GitHubPublisher {
  readonly kind = 'cli' as const;

  constructor(
    private readonly config: ApiConfig,
    readonly label: string,
  ) {}

  private async json<T>(
    args: string[],
    timeoutMs = this.config.githubPublishTimeoutMs,
  ): Promise<T> {
    try {
      const { stdout } = await execFileAsync(this.config.githubCli, args, {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GH_TOKEN: undefined },
      });
      return JSON.parse(stdout) as T;
    } catch (error) {
      throw classifyCliError(error);
    }
  }

  async createIssue(input: CreateIssueInput): Promise<GitHubIssue> {
    const body = `${sanitizeIssueBody(input.body)}\n\n${publishMarker(input.operationId)}\n`;
    const row = await this.json<Record<string, unknown>>([
      'api',
      '--method',
      'POST',
      `repos/${input.fullName}/issues`,
      '-f',
      `title=${input.title}`,
      '-f',
      `body=${body}`,
    ]);
    const issue = parseIssue(row);
    if (issue.id <= 0 || issue.number <= 0) {
      throw new GitHubPublishError('GitHub returned an invalid Issue identity', {
        status: null,
        retryable: false,
      });
    }
    return issue;
  }

  async findIssueByMarker(fullName: string, operationId: string): Promise<GitHubIssue | null> {
    const marker = publishMarker(operationId);
    const pages = await this.json<unknown>([
      'api',
      '--paginate',
      '--slurp',
      `repos/${fullName}/issues?state=all&per_page=100&sort=created&direction=desc`,
    ]);
    const flattened = Array.isArray(pages)
      ? pages.flatMap((entry) =>
          Array.isArray(entry)
            ? (entry as Record<string, unknown>[])
            : [entry as Record<string, unknown>],
        )
      : [];
    const found = flattened.find(
      (row) => typeof row.body === 'string' && row.body.includes(marker),
    );
    return found ? parseIssue(found) : null;
  }

  async getPullRequest(fullName: string, number: number): Promise<GitHubPullRequest> {
    const row = await this.json<Record<string, unknown>>([
      `api`,
      `repos/${fullName}/pulls/${number}`,
    ]);
    return parsePullRequest(row);
  }
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/** Mints GitHub App JWTs and per-repository installation tokens. */
class AppGitHubPublisher implements GitHubPublisher {
  readonly kind = 'app' as const;
  readonly label: string;
  private privateKey: string | null = null;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly config: ApiConfig & {
      githubAppId: number;
      githubAppPrivateKeyPath: string;
    },
    label: string,
  ) {
    this.label = label;
  }

  private appJwt(): string {
    if (this.privateKey === null) {
      try {
        this.privateKey = readFileSync(this.config.githubAppPrivateKeyPath, 'utf8');
      } catch {
        throw new GitHubPublishError(
          'GitHub App private key is not readable; the request was not sent',
          { status: null, retryable: false },
        );
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64url(
      JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.githubAppId }),
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    signer.end();
    return `${header}.${payload}.${signer.sign(this.privateKey).toString('base64url')}`;
  }

  private async request<T>(
    path: string,
    init: { method?: string; token: string; body?: unknown },
  ): Promise<{ data: T; headers: Headers }> {
    let response: Response;
    try {
      response = await fetch(`${this.config.githubApiBaseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${init.token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.config.githubPublishTimeoutMs),
      });
    } catch {
      throw new GitHubPublishError('GitHub did not answer in time; the result is unconfirmed', {
        status: null,
        retryable: true,
      });
    }
    const text = await response.text();
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new GitHubPublishError(
        `GitHub publish failed with HTTP ${response.status}${retryable ? ' (retryable)' : ''}`,
        { status: response.status, retryable },
      );
    }
    try {
      return { data: (text ? JSON.parse(text) : null) as T, headers: response.headers };
    } catch {
      throw new GitHubPublishError('GitHub returned unreadable JSON', {
        status: response.status,
        retryable: false,
      });
    }
  }

  private async installationToken(fullName: string): Promise<string> {
    const cached = this.tokens.get(fullName);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached.token;
    }
    const jwt = this.appJwt();
    const installation = await this.request<{ id: number }>(`/repos/${fullName}/installation`, {
      token: jwt,
    });
    const token = await this.request<{ token: string; expires_at: string }>(
      `/app/installations/${installation.data.id}/access_tokens`,
      { method: 'POST', token: jwt },
    );
    const expiresAt = Date.parse(token.data.expires_at);
    this.tokens.set(fullName, {
      token: token.data.token,
      expiresAt: Number.isNaN(expiresAt) ? Date.now() + 50 * 60_000 : expiresAt,
    });
    return token.data.token;
  }

  async createIssue(input: CreateIssueInput): Promise<GitHubIssue> {
    const token = await this.installationToken(input.fullName);
    const body = `${sanitizeIssueBody(input.body)}\n\n${publishMarker(input.operationId)}\n`;
    const created = await this.request<Record<string, unknown>>(`/repos/${input.fullName}/issues`, {
      method: 'POST',
      token,
      body: { title: input.title, body },
    });
    return parseIssue(created.data);
  }

  async findIssueByMarker(fullName: string, operationId: string): Promise<GitHubIssue | null> {
    const marker = publishMarker(operationId);
    const token = await this.installationToken(fullName);
    // listForRepo is ordered by creation; the marker is unique to this request,
    // so a bounded scan of the newest pages is enough and avoids Search's
    // indexing delay right after a create.
    let path = `/repos/${fullName}/issues?state=all&per_page=100&sort=created&direction=desc`;
    for (let page = 0; page < 5 && path; page += 1) {
      const result = await this.request<Record<string, unknown>[]>(path, { token });
      const found = result.data.find(
        (row) => typeof row.body === 'string' && row.body.includes(marker),
      );
      if (found) {
        return parseIssue(found);
      }
      const link = result.headers.get('link') ?? '';
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      path = next?.[1] ? next[1].replace(this.config.githubApiBaseUrl, '') : '';
    }
    return null;
  }

  async getPullRequest(fullName: string, number: number): Promise<GitHubPullRequest> {
    const token = await this.installationToken(fullName);
    const result = await this.request<Record<string, unknown>>(
      `/repos/${fullName}/pulls/${number}`,
      { token },
    );
    return parsePullRequest(result.data);
  }
}

/**
 * Builds the publisher from configuration. The App identity is preferred;
 * the dedicated-account CLI is an explicit fallback whose identity is recorded
 * so a deployment never claims App authorship it does not have.
 */
export function createGitHubPublisher(config: ApiConfig): GitHubPublisher {
  if (config.githubAppId && config.githubAppPrivateKeyPath) {
    const slug = config.githubAppSlug ?? 'moyu-publisher';
    return new AppGitHubPublisher(
      {
        ...config,
        githubAppId: config.githubAppId,
        githubAppPrivateKeyPath: config.githubAppPrivateKeyPath,
      },
      `${slug}[bot]`,
    );
  }
  return new CliGitHubPublisher(config, 'dedicated-github-account');
}
