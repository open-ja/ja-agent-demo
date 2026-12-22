import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initialSuspensionFormValues,
  parseSuspensionInputSchema,
  validateSuspensionForm,
} from '../suspensionSchema.ts';

const SAMPLE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['summary', 'amount', 'channels'],
  properties: {
    summary: { type: 'string', title: '问题摘要', minLength: 3 },
    amount: { type: 'number', title: '退款金额', minimum: 1, maximum: 10000 },
    priority: { type: 'string', title: '优先级', enum: ['low', 'medium', 'high'] },
    region: { type: 'string', title: '大区', enum: ['north', 'south', 'east', 'west'] },
    channels: {
      type: 'array',
      title: '通知渠道',
      items: { type: 'string', enum: ['email', 'sms', 'im'] },
    },
    urgent: { type: 'boolean', title: '是否加急', default: true },
  },
};

test('parseSuspensionInputSchema maps whitelisted JSON Schema fields to expected widgets', () => {
  const fields = parseSuspensionInputSchema(SAMPLE_SCHEMA);
  const byKey = new Map(fields.map((field) => [field.key, field]));
  assert.equal(byKey.get('summary')?.kind, 'text');
  assert.equal(byKey.get('amount')?.kind, 'number');
  assert.equal(byKey.get('priority')?.kind, 'radio');
  assert.equal(byKey.get('region')?.kind, 'select');
  assert.equal(byKey.get('channels')?.kind, 'multiselect');
  assert.equal(byKey.get('urgent')?.kind, 'boolean');
  assert.equal(byKey.get('summary')?.required, true);
  assert.equal(byKey.get('priority')?.required, false);
});

test('validateSuspensionForm enforces required fields, numeric bounds, and returns firstErrorKey', () => {
  const fields = parseSuspensionInputSchema(SAMPLE_SCHEMA);
  const initial = initialSuspensionFormValues(fields);
  assert.equal(initial.urgent, true);
  assert.deepEqual(initial.channels, []);

  const failed = validateSuspensionForm(fields, initial);
  assert.equal(failed.valid, false);
  assert.equal(failed.firstErrorKey, 'summary');
  assert.ok(failed.errors.amount);
  assert.ok(failed.errors.channels);

  const passed = validateSuspensionForm(fields, {
    summary: '物流破损申请全额退款',
    amount: '128.5',
    priority: 'high',
    region: 'east',
    channels: ['email', 'im'],
    urgent: false,
  });
  assert.equal(passed.valid, true);
  assert.equal(passed.firstErrorKey, null);
  assert.equal(passed.normalizedValues.amount, 128.5);
  assert.deepEqual(passed.normalizedValues.channels, ['email', 'im']);
  assert.equal(passed.normalizedValues.urgent, false);
});

test('validateSuspensionForm rejects out-of-range numbers and non-enum choices', () => {
  const fields = parseSuspensionInputSchema(SAMPLE_SCHEMA);
  const result = validateSuspensionForm(fields, {
    summary: 'valid',
    amount: 20000,
    priority: 'invalid_option',
    channels: ['email'],
  });
  assert.equal(result.valid, false);
  assert.equal(result.firstErrorKey, 'amount');
  assert.ok(result.errors.priority);
});
