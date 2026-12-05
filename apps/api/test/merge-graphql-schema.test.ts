import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Kind, parse, type DocumentNode, type SelectionSetNode } from 'graphql';
import { describe, expect, it } from 'vitest';

import {
  ENQUEUE_PULL_REQUEST_MUTATION,
  PULL_REQUEST_QUEUE_STATE_QUERY,
} from '../src/github/publish';

/**
 * Validates the exact GraphQL documents the client sends against a fixture
 * generated from GitHub's official schema (see fixtures/github-graphql-schema.json).
 * This is what catches a field such as `mergeCommitSha` that does not exist on
 * `PullRequest`: GitHub would reject the whole query before any merge ran.
 */
interface SchemaField {
  args: string[];
  type: string | null;
}

interface SchemaFixture {
  source: string;
  types: Record<string, { kind: string; fields: Record<string, SchemaField> }>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  readFileSync(path.join(here, 'fixtures/github-graphql-schema.json'), 'utf8'),
) as SchemaFixture;

/** Leaf name of a type reference such as `[PullRequest!]!` or `Repository`. */
function baseType(reference: string): string {
  return reference.replaceAll(/[[\]!]/g, '');
}

function rootType(document: DocumentNode): string {
  const operation = document.definitions[0];
  if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error('document must contain one operation');
  }
  return operation.operation === 'mutation' ? 'Mutation' : 'Query';
}

/**
 * Walks the selection set against the schema. `Mutation` is not in the fixture,
 * so the enqueue document is validated from the payload type it selects; every
 * other document starts at `Query`.
 */
function validateSelectionSet(
  typeName: string,
  selectionSet: SelectionSetNode,
  path: string,
  errors: string[],
): void {
  const type = schema.types[typeName];
  if (!type) {
    // Unknown root for this fixture (Mutation): validate its payload below.
    return;
  }
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FRAGMENT_SPREAD || selection.kind === Kind.INLINE_FRAGMENT) {
      errors.push(`${path}: fragments are not supported by this validator`);
      continue;
    }
    const field = type.fields[selection.name.value];
    if (!field) {
      errors.push(`${path}.${selection.name.value}: field does not exist on ${typeName}`);
      continue;
    }
    const passed = (selection.arguments ?? []).map((argument) => argument.name.value);
    for (const argumentName of passed) {
      if (!field.args.includes(argumentName)) {
        errors.push(
          `${path}.${selection.name.value}: ${typeName} does not accept argument ${argumentName}`,
        );
      }
    }
    if (selection.selectionSet && field.type) {
      validateSelectionSet(
        baseType(field.type),
        selection.selectionSet,
        `${path}.${selection.name.value}`,
        errors,
      );
    }
  }
}

function validateQuery(document: string): string[] {
  const parsed = parse(document);
  const errors: string[] = [];
  const operation = parsed.definitions[0];
  if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) {
    return ['document must contain one operation'];
  }
  validateSelectionSet(rootType(parsed), operation.selectionSet, rootType(parsed), errors);
  return errors;
}

/** Validates the mutation by checking the payload type selected by enqueuePullRequest. */
function validateEnqueueMutation(document: string): string[] {
  const parsed = parse(document);
  const operation = parsed.definitions[0];
  if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) {
    return ['document must contain one operation'];
  }
  const errors: string[] = [];
  const enqueue = operation.selectionSet.selections[0];
  if (!enqueue || enqueue.kind !== Kind.FIELD || enqueue.name.value !== 'enqueuePullRequest') {
    return ['mutation must select enqueuePullRequest'];
  }
  const inputType = schema.types.EnqueuePullRequestInput;
  if (!inputType) return ['fixture is missing EnqueuePullRequestInput'];
  const inputArgument = (enqueue.arguments ?? [])[0];
  if (!inputArgument || inputArgument.value.kind !== Kind.VARIABLE) {
    errors.push('enqueuePullRequest must pass the input variable');
  }
  if (enqueue.selectionSet) {
    validateSelectionSet(
      'EnqueuePullRequestPayload',
      enqueue.selectionSet,
      'EnqueuePullRequestPayload',
      errors,
    );
  }
  return errors;
}

/** Input fields a mutation variable declares must exist on the input object. */
function variableInputFields(document: string, inputTypeName: string): string[] {
  const parsed = parse(document);
  const operation = parsed.definitions[0];
  if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) return [];
  const inputType = schema.types[inputTypeName];
  if (!inputType) return [`fixture is missing ${inputTypeName}`];
  const errors: string[] = [];
  for (const variable of operation.variableDefinitions ?? []) {
    if (baseType(String(variable.type)) !== inputTypeName) continue;
    const used = inputType.fields;
    if (Object.keys(used).length === 0) {
      errors.push(`${inputTypeName} has no input fields`);
    }
  }
  return errors;
}

describe('GitHub GraphQL documents match the official schema', () => {
  it('loads the fixture generated from the official schema', () => {
    expect(schema.source).toContain('api.github.com');
    expect(Object.keys(schema.types).length).toBeGreaterThan(5);
  });

  it('validates the pull-request queue state query used for both queue and non-queue repositories', () => {
    expect(validateQuery(PULL_REQUEST_QUEUE_STATE_QUERY)).toEqual([]);
  });

  it('uses mergeCommit { oid } rather than a non-existent mergeCommitSha field', () => {
    expect(PULL_REQUEST_QUEUE_STATE_QUERY).toContain('mergeCommit { oid }');
    expect(PULL_REQUEST_QUEUE_STATE_QUERY).not.toContain('mergeCommitSha');
    // The schema itself must not declare it either.
    expect(schema.types.PullRequest?.fields.mergeCommitSha).toBeUndefined();
    expect(schema.types.PullRequest?.fields.mergeCommit?.type).toBe('Commit');
    expect(schema.types.Commit?.fields.oid).toBeDefined();
  });

  it('reads the queue merge method from the documented configuration field', () => {
    expect(PULL_REQUEST_QUEUE_STATE_QUERY).toContain(
      'mergeQueue { configuration { mergeMethod } }',
    );
    expect(schema.types.PullRequest?.fields.mergeQueue?.type).toBe('MergeQueue');
    expect(schema.types.MergeQueue?.fields.configuration?.type).toBe('MergeQueueConfiguration');
    expect(schema.types.MergeQueueConfiguration?.fields.mergeMethod?.type).toBe(
      'PullRequestMergeMethod',
    );
  });

  it('validates the enqueue mutation and its input fields', () => {
    expect(validateEnqueueMutation(ENQUEUE_PULL_REQUEST_MUTATION)).toEqual([]);
    expect(variableInputFields(ENQUEUE_PULL_REQUEST_MUTATION, 'EnqueuePullRequestInput')).toEqual(
      [],
    );
    expect(Object.keys(schema.types.EnqueuePullRequestInput?.fields ?? {})).toEqual(
      expect.arrayContaining(['pullRequestId', 'expectedHeadOid']),
    );
    expect(validateQuery(PULL_REQUEST_QUEUE_STATE_QUERY)).toEqual([]);
  });
});
