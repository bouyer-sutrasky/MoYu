import assert from 'node:assert/strict';
import test from 'node:test';

import { attentionFor, attentionTasks, recentTasks } from './myTasks.ts';

function conversation(id, task) {
  return {
    id,
    repositoryId: '11111111-1111-4111-8111-111111111111',
    mode: 'work',
    executionMode: 'discuss',
    source: 'web',
    externalKey: null,
    externalUrl: null,
    planRevision: null,
    baseBranch: 'main',
    baseCommit: null,
    model: null,
    title: id,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    task: task ? { id: `task-${id}`, ...task } : null,
  };
}

test('explicit check and conflict signals outrank awaiting review', () => {
  const failedCheck = conversation('check', {
    state: 'awaiting_review',
    checkState: 'failed',
  });
  const conflict = conversation('conflict', { state: 'blocked', conflict: true });
  const review = conversation('review', { state: 'awaiting_review', checkState: 'passed' });
  const genericBlocked = conversation('blocked', { state: 'blocked' });

  assert.equal(attentionFor(failedCheck)?.label, '检查失败');
  assert.equal(attentionFor(conflict)?.label, '有冲突');
  assert.equal(attentionFor(review)?.label, '待审查');
  // A generic blocked task is not mislabeled as a conflict.
  assert.equal(attentionFor(genericBlocked)?.label, '受阻');

  const ordered = attentionTasks([review, genericBlocked, conflict, failedCheck]).map(
    (item) => item.id,
  );
  assert.deepEqual(ordered, ['check', 'conflict', 'review', 'blocked']);
});

test('queued, running and stopping tasks stay in the recent list', () => {
  const recent = recentTasks([
    conversation('queued', { state: 'queued' }),
    conversation('running', { state: 'running' }),
    conversation('stopping', { state: 'stopping' }),
    conversation('review', { state: 'awaiting_review' }),
  ]);
  assert.deepEqual(
    recent.map((item) => item.id),
    ['queued', 'running', 'stopping'],
  );
});
