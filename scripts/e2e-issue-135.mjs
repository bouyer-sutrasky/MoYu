#!/usr/bin/env node
/**
 * Issue #135 real-runtime evidence: owner confirmation, the conversation `⋯`
 * menu, reopen, and real runtime approvals.
 *
 * This script assumes the isolated M5-B matrix stack is already up with the
 * patched runtime that advertises `complete`, `reopen`, and `approvals`:
 *
 *   M5B_MATRIX_UPSTREAM_BUILD=/root/src/upstream/m5b-review-build2 \
 *   M5B_MATRIX_PG_PORT=55435 bash scripts/m5b/matrix/stack.sh up
 *   node scripts/e2e-issue-135.mjs
 *
 * Every state is read back from PostgreSQL, the real API, or the runtime Bridge;
 * nothing here writes a state field directly. The only fixture files configure
 * the loopback provider to ask for a real approval and later report ready.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';
import pg from 'pg';

const { Client } = pg;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const state = loadState();
const API = `http://127.0.0.1:${process.env.M5B_MATRIX_API_PORT ?? state.M5B_MATRIX_API_PORT ?? 4510}`;
const RUN = process.env.M5B_EVIDENCE_DIR ?? join(ROOT, 'docs/evidence/issue-135', `run-${stamp()}`);
const CONTROL = process.env.M5B_MATRIX_CONTROL ?? '/tmp/m5bmatrix/control';
const DB =
  process.env.M5B_MATRIX_PG_URL ??
  state.M5B_MATRIX_PG_URL ??
  `postgres://moyu@127.0.0.1:${process.env.M5B_MATRIX_PG_PORT ?? 55435}/${process.env.M5B_MATRIX_DB ?? 'm5b_matrix'}`;
const screenshots = [];

function loadState() {
  const file =
    process.env.M5B_MATRIX_STATE ??
    `${process.env.M5B_MATRIX_RUN ?? '/tmp/m5bmatrix'}/protected/state.env`;
  const values = {};
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = /^export ([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) values[match[1]] = match[2];
    }
  } catch {
    /* fall through to the process environment */
  }
  return { ...values, ...process.env };
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function fail(message) {
  throw new Error(message);
}

async function waitFor(description, fn, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  fail(`timed out waiting for ${description}`);
}

async function api(method, path, body) {
  const headers = { cookie: `moyu_session=${state.M5B_SESSION_TOKEN}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { status: response.status, body: payload };
}

async function query(sql, params = []) {
  const client = new Client({ connectionString: DB });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

async function taskRow(taskId) {
  const rows = await query(
    `select id, conversation_id as "conversationId", state, version, upstream_ticket_id as "ticketId",
            pending_approvals as "pendingApprovals", completed_confirmed_by as "confirmedBy",
            completed_confirmed_at as "confirmedAt", reopened_at as "reopenedAt",
            reopened_by as "reopenedBy", reopen_count as "reopenCount",
            runtime_ended as "runtimeEnded"
       from task_links where id = $1`,
    [taskId],
  );
  if (!rows[0]) fail(`task ${taskId} not found`);
  return rows[0];
}

async function ticket(ticketId) {
  const response = await fetch(`${state.M5B_BRIDGE_URL}/bridge/v1/tickets/${ticketId}`, {
    headers: { authorization: `Bearer ${state.M5B_BRIDGE_TOKEN}` },
  });
  if (!response.ok) fail(`bridge ticket ${ticketId} answered ${response.status}`);
  return response.json();
}

async function createTask(label) {
  const created = await api('POST', '/api/v1/conversations', {
    repositoryId: state.M5B_REPOSITORY_ID,
    mode: 'work',
    executionMode: 'execute',
    baseBranch: 'main',
    clientRequestId: `issue-135-${label}-${randomUUID()}`,
    model: { provider: 'local-test', model: 'local-test' },
  });
  if (created.status !== 201)
    fail(`create conversation answered ${created.status}: ${JSON.stringify(created.body)}`);
  const conversation = created.body.data.conversation;
  const message = await api('POST', `/api/v1/conversations/${conversation.id}/messages`, {
    clientMessageId: `message-${randomUUID()}`,
    text: `Issue 135 ${label}: exercise the owner review and approval flow.`,
  });
  if (![200, 201, 202].includes(message.status)) fail(`send message answered ${message.status}`);
  return { conversationId: conversation.id, taskId: conversation.task.id };
}

async function approvals(taskId) {
  const response = await api('GET', `/api/v1/tasks/${taskId}/approvals`);
  if (response.status !== 200) fail(`approvals answered ${response.status}`);
  return response.body.data.approvals;
}

async function command(taskId, action, extra = {}, clientCommandId = null) {
  const task = await taskRow(taskId);
  const commandId = clientCommandId ?? `${action}-${randomUUID()}`;
  const response = await api('POST', `/api/v1/tasks/${taskId}/${action}`, {
    expectedVersion: Number(task.version),
    clientCommandId: commandId,
    ...extra,
  });
  return { status: response.status, body: response.body, task, clientCommandId: commandId };
}

async function message(conversationId, text) {
  const response = await api('POST', `/api/v1/conversations/${conversationId}/messages`, {
    clientMessageId: `message-${randomUUID()}`,
    text,
  });
  if (response.status !== 202) fail(`follow-up message answered ${response.status}`);
  return response.body.data.message.id;
}

async function messageRead(conversationId, messageId) {
  const response = await api(
    'GET',
    `/api/v1/conversations/${conversationId}/messages/${messageId}`,
  );
  if (response.status !== 200) return false;
  return response.body.data.message.delivery?.state === 'read';
}

function writeControl(name, value) {
  mkdirSync(CONTROL, { recursive: true });
  const path = join(CONTROL, name);
  writeFileSync(path, JSON.stringify(value));
  // The provider runs as the unprivileged matrix identity; root's default 0600
  // would leave the fixture unreadable and hide the scenario behind a timeout.
  chmodSync(path, 0o644);
}

function record(name, value) {
  checks[name] = value;
  console.log(`${name}=${JSON.stringify(value)}`);
}

const checks = {
  startedAt: new Date().toISOString(),
  api: API,
  runtime: state.M5B_BRIDGE_URL,
  runtimeBuild: process.env.M5B_MATRIX_UPSTREAM_BUILD ?? null,
};

async function screenshot(page, name, mode = 0o600) {
  mkdirSync(RUN, { recursive: true });
  const path = join(RUN, name);
  await page.screenshot({ path });
  chmodSync(path, mode);
  screenshots.push(path);
  return path;
}

async function main() {
  mkdirSync(RUN, { recursive: true });
  console.log(`evidence=${RUN}`);
  console.log(`db=${DB}`);
  writeControl('worker-approval.json', {
    action: 'merge pull request #7',
    details: 'Squash merge the reviewed change into main; the owner must approve it first.',
    request_id: 'issue-135-approval',
  });
  writeControl('worker-report.json', {
    state: 'ready',
    summary: 'Issue 135 probe ready for owner review.',
  });

  // 1. A real workspace task asks for approval; the runtime keeps its ticket open.
  const first = await createTask('approval');
  record('taskA', first);
  await waitFor(
    'the runtime to accept the task',
    async () => (await taskRow(first.taskId)).ticketId,
  );
  const firstTicket = (await taskRow(first.taskId)).ticketId;
  await waitFor('a real approval request', async () =>
    (await approvals(first.taskId)).find((row) => row.state === 'pending'),
  );
  const pending = (await approvals(first.taskId)).find((row) => row.state === 'pending');
  record('approvalRequested', {
    approvalId: pending.approvalId,
    action: pending.action,
    state: pending.state,
    runtimeEvidence: pending.runtimeEvidence,
  });
  await waitFor('awaiting_review', async () => {
    const task = await taskRow(first.taskId);
    return task.state === 'awaiting_review' ? task : false;
  });
  const reviewed = await taskRow(first.taskId);
  record('awaitingReview', {
    state: reviewed.state,
    ticketId: reviewed.ticketId,
    pendingApprovals: reviewed.pendingApprovals,
  });
  // The pending-approval menu and dialog are captured before the decision changes them.
  await capture(first, 'pending');
  const runtimeBefore = await ticket(firstTicket);
  record('runtimeBeforeApproval', {
    state: runtimeBefore.state,
    ended: runtimeBefore.ended,
    approvals: runtimeBefore.approvals,
  });

  // 2. The owner approves through the real API; the runtime records the decision and the audit row.
  const approved = await command(first.taskId, `approvals/${pending.id}`, {
    decision: 'approved',
    note: 'Looks safe; merge it.',
  });
  record('approveResponse', {
    status: approved.status,
    operation: approved.body?.data?.operation?.kind,
  });
  // The runtime event marks the request approved; the platform's audit fields are
  // written when the operation settles, so wait for them rather than the state alone.
  await waitFor('the approval decision with its audit to be recorded', async () => {
    const rows = await approvals(first.taskId);
    return (
      rows.find((row) => row.id === pending.id && row.state === 'approved' && row.decidedBy) ??
      false
    );
  });
  const decided = (await approvals(first.taskId)).find((row) => row.id === pending.id);
  record('approvalDecided', {
    state: decided.state,
    decidedBy: decided.decidedBy,
    decisionNote: decided.decisionNote,
    decisionOperationId: decided.decisionOperationId,
  });
  await waitFor('the runtime approval decision', async () => {
    const snapshot = await ticket(firstTicket);
    return (
      snapshot.approvals?.find(
        (row) => row.id === pending.approvalId && row.state === 'approved',
      ) ?? false
    );
  });
  record('runtimeAfterApproval', await ticket(firstTicket));
  // A browser retry after settlement must replay the original operation, not 409 on the decided request.
  const replayResponse = await api(
    'POST',
    `/api/v1/tasks/${first.taskId}/approvals/${pending.id}`,
    {
      expectedVersion: approved.task.version,
      clientCommandId: approved.clientCommandId,
      decision: 'approved',
      note: 'Looks safe; merge it.',
    },
  );
  record('approvalReplayAfterSettlement', {
    status: replayResponse.status,
    sameOperation: replayResponse.body?.data?.operation?.id === approved.body?.data?.operation?.id,
  });
  if (
    replayResponse.status !== 200 ||
    replayResponse.body?.data?.operation?.id !== approved.body?.data?.operation?.id
  ) {
    fail('a settled approval did not replay idempotently');
  }

  // 3. A follow-up continues the same runtime Ticket.
  const followUp = await message(
    first.conversationId,
    'Please also verify the owner confirmation path.',
  );
  await waitFor('the follow-up delivery to be read', async () =>
    messageRead(first.conversationId, followUp),
  );
  const afterFollowUp = await taskRow(first.taskId);
  record('followUp', {
    ticketId: afterFollowUp.ticketId,
    sameTicket: afterFollowUp.ticketId === firstTicket,
    state: afterFollowUp.state,
    pendingApprovals: afterFollowUp.pendingApprovals,
  });
  if (afterFollowUp.ticketId !== firstTicket)
    fail('the follow-up created a different runtime ticket');
  await waitFor('awaiting_review again after the follow-up', async () => {
    const task = await taskRow(first.taskId);
    return task.state === 'awaiting_review' ? task : false;
  });

  // 4. The owner marks it completed; the runtime ends the same Ticket as a person's completion.
  const complete = await command(first.taskId, 'complete');
  record('completeResponse', {
    status: complete.status,
    operation: complete.body?.data?.operation?.kind,
  });
  await waitFor('the task to become completed with its confirmation audit', async () => {
    const task = await taskRow(first.taskId);
    return task.state === 'completed' && task.confirmedBy ? task : false;
  });
  const completed = await taskRow(first.taskId);
  const runtimeCompleted = await ticket(firstTicket);
  record('completed', {
    state: completed.state,
    confirmedBy: completed.confirmedBy,
    confirmedAt: completed.confirmedAt,
    runtimeEnded: runtimeCompleted.ended,
    runtimeState: runtimeCompleted.state,
  });
  if (runtimeCompleted.ended?.by !== 'human' || runtimeCompleted.ended?.outcome !== 'completed') {
    fail('the runtime ticket did not end as a human completion');
  }

  // The completed menu is the After baseline for 「重新打开」.
  await capture(first, 'completed');

  // 5. The owner reopens the same Ticket and continues with a new instruction.
  const beforeReopen = await taskRow(first.taskId);
  const reopen = await command(first.taskId, 'reopen');
  record('reopenResponse', {
    status: reopen.status,
    operation: reopen.body?.data?.operation?.kind,
  });
  // The dispatcher settles the reopen and writes the audit (reopened_at/by and
  // reopen_count+1); sampling only the projected state would record the count
  // before that transaction committed.
  const reopened = await waitFor('the reopen to settle with its audit', async () => {
    const task = await taskRow(first.taskId);
    return task.state !== 'completed' &&
      task.reopenCount === beforeReopen.reopenCount + 1 &&
      task.reopenedAt
      ? task
      : false;
  });
  const runtimeReopened = await ticket(firstTicket);
  record('reopened', {
    state: reopened.state,
    sameTicket: reopened.ticketId === firstTicket,
    reopenCountBefore: beforeReopen.reopenCount,
    reopenCount: reopened.reopenCount,
    reopenedBy: reopened.reopenedBy,
    reopenedAt: reopened.reopenedAt,
    runtimeEnded: runtimeReopened.ended,
    runtimeState: runtimeReopened.state,
  });
  if (reopened.ticketId !== firstTicket) fail('reopen changed the runtime ticket');
  if (reopened.reopenCount !== beforeReopen.reopenCount + 1) {
    fail('the reopen audit did not increment reopen_count');
  }
  if (!reopened.reopenedBy) fail('the reopen audit did not record the owner');
  if (runtimeReopened.ended) fail('the runtime ticket stayed ended after reopen');
  const reopenedMessage = await message(
    first.conversationId,
    'Continue after reopen: verify the new instruction is read.',
  );
  await waitFor('the reopened instruction to be read', async () =>
    messageRead(first.conversationId, reopenedMessage),
  );

  // 6. A rejection is a real, audited decision too.
  writeControl('worker-approval.json', {
    action: 'delete the archived branch',
    details: 'The branch is old, but the owner must decide first.',
    request_id: 'issue-135-reject',
  });
  const second = await createTask('rejection');
  await waitFor('the second task to ask for approval', async () => {
    const rows = await approvals(second.taskId);
    return rows.find((row) => row.state === 'pending') ?? false;
  });
  const rejectPending = (await approvals(second.taskId)).find((row) => row.state === 'pending');
  const rejected = await command(second.taskId, `approvals/${rejectPending.id}`, {
    decision: 'rejected',
    note: 'Keep the branch for now.',
  });
  record('rejectResponse', {
    status: rejected.status,
    operation: rejected.body?.data?.operation?.kind,
  });
  await waitFor('the rejection with its audit to be recorded', async () => {
    const rows = await approvals(second.taskId);
    return (
      rows.find(
        (row) => row.id === rejectPending.id && row.state === 'rejected' && row.decidedBy,
      ) ?? false
    );
  });
  const rejectRow = (await approvals(second.taskId)).find((row) => row.id === rejectPending.id);
  const secondTask = await taskRow(second.taskId);
  const secondRuntime = await ticket(secondTask.ticketId);
  record('rejected', {
    state: rejectRow.state,
    decidedBy: rejectRow.decidedBy,
    decisionNote: rejectRow.decisionNote,
    runtimeDecision: secondRuntime.approvals?.find((row) => row.id === rejectPending.approvalId),
  });

  // 7. The After menu and approval dialog, in a real browser.
  await capture(first, 'reviewed');

  checks.finishedAt = new Date().toISOString();
  checks.screenshots = screenshots.map((path) => relative(ROOT, path));
  checks.accepted = true;
  writeFileSync(join(RUN, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
  console.log('accepted=true');
}

async function capture(task, kind) {
  const taskState = await taskRow(task.taskId);
  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ];
  for (const scheme of ['light', 'dark']) {
    for (const viewport of viewports) {
      const browser = await chromium.launch({ headless: true });
      try {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          colorScheme: scheme,
          deviceScaleFactor: 1,
        });
        await context.addCookies([
          {
            name: 'moyu_session',
            value: state.M5B_SESSION_TOKEN,
            url: `${API}/`,
            httpOnly: true,
            sameSite: 'Lax',
          },
        ]);
        const page = await context.newPage();
        await page.goto(
          `${API}/?repo=${state.M5B_REPOSITORY_ID}&conversation=${task.conversationId}`,
        );
        await page.getByTestId('task-actions-menu').waitFor({ timeout: 30_000 });
        await page.getByTestId('task-actions-menu').click();
        await page.getByRole('menu', { name: '任务操作' }).waitFor();
        await screenshot(page, `after-menu-${kind}-${viewport.name}-${scheme}.png`, 0o644);
        const approvalsItem = page.getByTestId('task-actions-approvals');
        if (kind === 'pending' && (await approvalsItem.count()) > 0) {
          await approvalsItem.click();
          await page.getByRole('dialog', { name: '处理审批' }).waitFor();
          await screenshot(page, `after-approval-dialog-${viewport.name}-${scheme}.png`, 0o644);
        }
      } finally {
        await browser.close();
      }
    }
  }
  checks[`capture_${kind}`] = { taskState: taskState.state, screenshots: screenshots.length };
}

main().catch((error) => {
  checks.accepted = false;
  checks.error = error instanceof Error ? error.message : String(error);
  try {
    mkdirSync(dirname(join(RUN, 'checks.json')), { recursive: true });
    writeFileSync(join(RUN, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
  } catch {
    /* the error above is the one to report */
  }
  console.error(`FAIL: ${checks.error}`);
  process.exitCode = 1;
});
