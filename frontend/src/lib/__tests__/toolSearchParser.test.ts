/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isToolSearchCall, parseToolSearchCall } from '../toolSearchParser.ts';

test('isToolSearchCall identifies tool_search case-insensitively and ignores other tools', () => {
  assert.equal(isToolSearchCall('tool_search'), true);
  assert.equal(isToolSearchCall(' TOOL_SEARCH '), true);
  assert.equal(isToolSearchCall('lookup_order'), false);
  assert.equal(isToolSearchCall(''), false);
  assert.equal(isToolSearchCall(null), false);
  assert.equal(isToolSearchCall(undefined), false);
});

test('parseToolSearchCall extracts query, limit, and structured discoveredTools from live details', () => {
  const parsed = parseToolSearchCall(
    { query: 'billing invoice refund', limit: 5 },
    { discoveredTools: ['query_invoice', 'create_ticket', 'query_invoice'] },
  );

  assert.equal(parsed.query, 'billing invoice refund');
  assert.equal(parsed.limit, 5);
  assert.deepEqual(parsed.discoveredTools, ['query_invoice', 'create_ticket']);
  assert.equal(parsed.noMatches, false);
});

test('parseToolSearchCall parses JSON-string arguments and nested details.discoveredTools', () => {
  const parsed = parseToolSearchCall(
    '{"query":"巡检 集群","limit":"3"}',
    JSON.stringify({
      details: { discoveredTools: ['check_cluster_health', 'inspect_service_logs'] },
    }),
  );

  assert.equal(parsed.query, '巡检 集群');
  assert.equal(parsed.limit, 3);
  assert.deepEqual(parsed.discoveredTools, ['check_cluster_health', 'inspect_service_logs']);
  assert.equal(parsed.noMatches, false);
});

test('parseToolSearchCall parses canonical ToolSearchTool plain-text bullet summary', () => {
  const text = [
    'Loaded 2 tool(s). They are available on your next turn:',
    '- lookup_invoice: Query customer billing invoice details',
    '- open_support_ticket: Create an enterprise support ticket',
  ].join('\n');

  const parsed = parseToolSearchCall({ query: 'invoice ticket' }, text);

  assert.equal(parsed.query, 'invoice ticket');
  assert.deepEqual(parsed.discoveredTools, ['lookup_invoice', 'open_support_ticket']);
  assert.equal(parsed.toolDescriptions.lookup_invoice, 'Query customer billing invoice details');
  assert.equal(parsed.toolDescriptions.open_support_ticket, 'Create an enterprise support ticket');
  assert.equal(parsed.noMatches, false);
});

test('parseToolSearchCall reads structured details.summaries for live SSE descriptions', () => {
  const fromTopLevel = parseToolSearchCall(
    { query: 'billing' },
    {
      discoveredTools: ['query_invoice', 'create_ticket'],
      summaries: {
        query_invoice: 'Look up customer invoice status',
        create_ticket: 'Open a new support ticket',
      },
    },
  );
  assert.deepEqual(fromTopLevel.discoveredTools, ['query_invoice', 'create_ticket']);
  assert.equal(fromTopLevel.toolDescriptions.query_invoice, 'Look up customer invoice status');
  assert.equal(fromTopLevel.toolDescriptions.create_ticket, 'Open a new support ticket');

  const fromNestedDetails = parseToolSearchCall(
    '{"query":"ops"}',
    {
      details: {
        discoveredTools: ['check_cluster_health'],
        summaries: {
          check_cluster_health: 'Inspect cluster node readiness and pod pressure',
        },
      },
    },
  );
  assert.deepEqual(fromNestedDetails.discoveredTools, ['check_cluster_health']);
  assert.equal(
    fromNestedDetails.toolDescriptions.check_cluster_health,
    'Inspect cluster node readiness and pod pressure',
  );
});

test('parseToolSearchCall detects empty match states including multiline queries', () => {
  const fromEmptyDetails = parseToolSearchCall({ query: 'quantum' }, { discoveredTools: [] });
  assert.equal(fromEmptyDetails.query, 'quantum');
  assert.deepEqual(fromEmptyDetails.discoveredTools, []);
  assert.equal(fromEmptyDetails.noMatches, true);

  const fromEmptyText = parseToolSearchCall(
    undefined,
    'No matching deferred tools found for query: nonexistent capability',
  );
  assert.equal(fromEmptyText.query, 'nonexistent capability');
  assert.deepEqual(fromEmptyText.discoveredTools, []);
  assert.equal(fromEmptyText.noMatches, true);

  const fromMultilineEmptyText = parseToolSearchCall(
    undefined,
    'No matching deferred tools found for query: line one\nline two',
  );
  assert.equal(fromMultilineEmptyText.query, 'line one\nline two');
  assert.deepEqual(fromMultilineEmptyText.discoveredTools, []);
  assert.equal(fromMultilineEmptyText.noMatches, true);
});

test('parseToolSearchCall stays calm on in-flight calls and malformed/error payloads', () => {
  const pending = parseToolSearchCall({ query: 'order status' }, undefined);
  assert.equal(pending.query, 'order status');
  assert.deepEqual(pending.discoveredTools, []);
  assert.equal(pending.noMatches, false);

  const malformed = parseToolSearchCall('{not-json', 'Invalid arguments: query is required');
  assert.equal(malformed.query, null);
  assert.deepEqual(malformed.discoveredTools, []);
  assert.equal(malformed.noMatches, false);
});

test('parseToolSearchCall preserves unique tool order when some discovered tools omit summaries', () => {
  const parsed = parseToolSearchCall(
    { query: 'invoice service health', limit: 4 },
    {
      discoveredTools: ['lookup_invoice', 'inspect_service_health', 'lookup_invoice'],
      summaries: {
        lookup_invoice: 'Look up enterprise billing invoice details',
      },
    },
  );

  assert.equal(parsed.query, 'invoice service health');
  assert.equal(parsed.limit, 4);
  assert.deepEqual(parsed.discoveredTools, ['lookup_invoice', 'inspect_service_health']);
  assert.equal(parsed.toolDescriptions.lookup_invoice, 'Look up enterprise billing invoice details');
  assert.equal(parsed.toolDescriptions.inspect_service_health, undefined);
  assert.equal(parsed.noMatches, false);
});
