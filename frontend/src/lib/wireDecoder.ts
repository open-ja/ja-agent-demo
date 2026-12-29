import type {
  AgentStreamEvent,
  DeliveryMode,
  GuardrailNotice,
  LoopGuardNotice,
  RunBudgetView,
  SubRunLiveEvent,
  SuspensionBatch,
  SuspensionItem,
  SuspensionItemKind,
  UnknownOutcome,
} from '../types.ts';
import { formatDualCursor, normalizeDualCursor } from './dualCursor.ts';

/**
 * Canonical decoder translating real Ja 1.0.0 `AgentEventWireCodec` SSE envelopes into
 * normalized frontend `AgentStreamEvent` domain payloads.
 *
 * Also handles legacy flat demo frames seamlessly so incremental migrations and existing unit
 * tests remain compatible, while tagging ID-only / sparse journal replay frames with
 * `requiresSnapshotResync: true` so the store fetches an authoritative `RunSnapshot`.
 *
 * Kept free of DOM/React dependencies so Node's native TS test runner executes it directly.
 *
 * @author kongweiguang
 */

export interface DecodedWireEvent {
  eventName: string;
  event: AgentStreamEvent;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Parses the Ja 1.0.0 `deliveryMode` wire discriminator, defaulting to `'LIVE'` when absent
 * so legacy flat frames and pre-1.0 servers keep immediate wait-milestone parking semantics.
 */
export function normalizeDeliveryMode(value: unknown): DeliveryMode {
  if (typeof value === 'string' && value.trim().toUpperCase() === 'REPLAY') return 'REPLAY';
  return 'LIVE';
}

/**
 * Parses a decimal string or finite number into a safe numeric value without discarding
 * Java `BigDecimal` strings serialized by `AgentEventWireCodec.moneyToJson`.
 * Returns `null` when absent or invalid; preserves real `0`.
 */
export function parseDecimalAmount(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Extracts text or concatenated `TextContent` blocks from wire `Message`/`ToolResult` content. */
function extractContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join('') : '';
}

function extractErrorText(error: unknown): { code?: string; message?: string } {
  if (typeof error === 'string') return { message: error };
  if (!isRecord(error)) return {};
  return {
    code: asNonEmptyString(error.errorCode) ?? asNonEmptyString(error.code),
    message: asNonEmptyString(error.message),
  };
}

function normalizeWireRunKey(runKey: unknown): { sessionId?: string; runId?: string } {
  if (!isRecord(runKey)) return {};
  return {
    sessionId: asNonEmptyString(runKey.sessionId),
    runId: asNonEmptyString(runKey.runId),
  };
}

function normalizeSuspensionKind(rawKind: unknown): SuspensionItemKind {
  const normalized = typeof rawKind === 'string' ? rawKind.trim().toUpperCase() : '';
  if (normalized === 'USER_INPUT' || normalized === 'INPUT') return 'INPUT';
  if (normalized === 'CHILD_WAIT') return 'CHILD_WAIT';
  if (normalized === 'EXTERNAL_CALL') return 'EXTERNAL_CALL';
  return 'APPROVAL';
}

function computeTimeoutSeconds(waitUntil: unknown, referenceTime?: string): number {
  const targetStr = asNonEmptyString(waitUntil);
  if (!targetStr) return 30;
  const targetMs = Date.parse(targetStr);
  if (!Number.isFinite(targetMs)) return 30;
  const refMs = referenceTime ? Date.parse(referenceTime) : Date.now();
  const baseMs = Number.isFinite(refMs) ? refMs : Date.now();
  return Math.max(0, Math.round((targetMs - baseMs) / 1000));
}

/**
 * Normalizes one `AgentEventWireCodec` `SuspensionItem` (wire `USER_INPUT` + `request.schema`)
 * into the REST frontend shape (`INPUT` + `input.schema`). Passes already-normalized items through.
 */
export function normalizeWireSuspensionItem(raw: unknown, referenceTime?: string): SuspensionItem | null {
  if (!isRecord(raw)) return null;
  const itemId = asNonEmptyString(raw.itemId);
  if (!itemId) return null;

  const request = isRecord(raw.request) ? raw.request : null;
  const kind = normalizeSuspensionKind(raw.kind ?? request?.kind);
  const callIndex = asFiniteNumber(raw.callIndex) ?? asFiniteNumber(raw.ordinal) ?? 0;
  const state = asNonEmptyString(raw.state)?.toUpperCase() ?? 'PENDING';
  const answer = isRecord(raw.answer) ? raw.answer : null;

  const item: SuspensionItem = {
    itemId,
    callIndex,
    intentId: asNonEmptyString(raw.intentId) ?? null,
    kind,
    state,
    expiresAt: asNonEmptyString(raw.expiresAt) ?? null,
    answeredBy: asNonEmptyString(raw.answeredBy) ?? asNonEmptyString(raw.actor) ?? null,
    answeredAt: asNonEmptyString(raw.answeredAt) ?? asNonEmptyString(raw.decidedAt) ?? null,
    answer,
  };

  if (kind === 'APPROVAL') {
    if (isRecord(raw.approval)) {
      item.approval = {
        toolCallId: asString(raw.approval.toolCallId) ?? '',
        toolName: asString(raw.approval.toolName) ?? 'tool',
        argumentSummary: isRecord(raw.approval.argumentSummary) ? raw.approval.argumentSummary : {},
        reason: asString(raw.approval.reason) ?? null,
      };
    } else if (request) {
      item.approval = {
        toolCallId: asString(request.toolCallId) ?? '',
        toolName: asString(request.toolName) ?? 'tool',
        argumentSummary: isRecord(request.argumentSummary) ? request.argumentSummary : {},
        reason: asString(request.reason) ?? null,
      };
    }
  } else if (kind === 'INPUT') {
    if (isRecord(raw.input)) {
      item.input = {
        title: asString(raw.input.title) ?? '补充信息',
        description: asString(raw.input.description) ?? null,
        schema: isRecord(raw.input.schema) ? raw.input.schema : {},
      };
    } else if (request) {
      item.input = {
        title: asString(request.title) ?? '补充信息',
        description: asString(request.description) ?? null,
        schema: isRecord(request.schema) ? request.schema : {},
      };
    }
  } else if (kind === 'CHILD_WAIT') {
    if (isRecord(raw.childWait)) {
      const childRunIds = Array.isArray(raw.childWait.childRunIds)
        ? raw.childWait.childRunIds.map((id) => String(id)).filter(Boolean)
        : [];
      item.childWait = {
        childRunIds,
        requireAll: raw.childWait.requireAll !== false,
        timeoutSeconds: asFiniteNumber(raw.childWait.timeoutSeconds) ?? 30,
      };
    } else if (request) {
      const childRuns = Array.isArray(request.childRuns) ? request.childRuns : [];
      const childRunIds = childRuns
        .map((entry) => {
          if (typeof entry === 'string') return entry;
          if (isRecord(entry)) return asNonEmptyString(entry.runId) ?? '';
          return '';
        })
        .filter(Boolean);
      item.childWait = {
        childRunIds,
        requireAll: request.requireAll !== false,
        timeoutSeconds: computeTimeoutSeconds(request.waitUntil, referenceTime),
      };
    }
  } else if (kind === 'EXTERNAL_CALL') {
    if (isRecord(raw.externalCall)) {
      item.externalCall = {
        toolCallId: asString(raw.externalCall.toolCallId) ?? '',
        toolName: asString(raw.externalCall.toolName) ?? 'external_tool',
        arguments: isRecord(raw.externalCall.arguments) ? raw.externalCall.arguments : {},
        executionTarget: asString(raw.externalCall.executionTarget) ?? 'client',
      };
    } else if (request) {
      item.externalCall = {
        toolCallId: asString(request.toolCallId) ?? '',
        toolName: asString(request.toolName) ?? 'external_tool',
        arguments: isRecord(request.arguments) ? request.arguments : {},
        executionTarget: asString(request.executionTarget) ?? 'client',
      };
    }
  }

  return item;
}

/** Normalizes a wire or REST `SuspensionBatch` into the unified frontend `SuspensionBatch`. */
export function normalizeWireSuspensionBatch(raw: unknown, fallbackRunId?: string): SuspensionBatch | null {
  if (!isRecord(raw)) return null;
  const batchId = asNonEmptyString(raw.batchId);
  if (!batchId) return null;
  const runKey = normalizeWireRunKey(raw.runKey);
  const createdAt = asNonEmptyString(raw.createdAt) ?? new Date().toISOString();
  const serverTime = asNonEmptyString(raw.serverTime) ?? createdAt;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: SuspensionItem[] = [];
  for (const rawItem of rawItems) {
    const normalized = normalizeWireSuspensionItem(rawItem, serverTime);
    if (normalized) items.push(normalized);
  }
  return {
    batchId,
    runId: asNonEmptyString(raw.runId) ?? runKey.runId ?? fallbackRunId ?? '',
    revision: asFiniteNumber(raw.revision) ?? 0,
    state: asNonEmptyString(raw.state)?.toUpperCase() ?? 'OPEN',
    createdAt,
    readyAt: asNonEmptyString(raw.readyAt) ?? null,
    serverTime,
    items,
  };
}

function readMoneyField(raw: unknown): { amount: number | string | null; currency: string | null } {
  if (raw === null) return { amount: null, currency: null };
  if (!isRecord(raw)) return { amount: null, currency: null };
  const rawAmount = raw.amount;
  let amount: number | string | null = null;
  if (typeof rawAmount === 'number' && Number.isFinite(rawAmount)) {
    amount = rawAmount;
  } else if (typeof rawAmount === 'string' && rawAmount.trim() && /^[+-]?\d+(?:\.\d+)?$/.test(rawAmount.trim())) {
    amount = rawAmount.trim();
  }
  const currency = asNonEmptyString(raw.currency) ?? null;
  return { amount, currency };
}

/**
 * Normalizes either a wire `budget.updated` payload (`{ accounting, budget }`) or a flat
 * REST `RunBudgetView` into a unified `RunBudgetView` while preserving exact decimal strings.
 */
export function normalizeWireBudget(payload: unknown): RunBudgetView | null {
  if (!isRecord(payload)) return null;

  const hasWirePair = isRecord(payload.accounting) || isRecord(payload.budget);
  const accounting = isRecord(payload.accounting) ? payload.accounting : null;
  const budgetCap = isRecord(payload.budget) ? payload.budget : (hasWirePair ? null : payload);

  if (hasWirePair && (accounting || budgetCap)) {
    const consumed = accounting && isRecord(accounting.consumedUsage) ? accounting.consumedUsage : null;
    const maxCost = budgetCap && 'maxCost' in budgetCap
      ? readMoneyField(budgetCap.maxCost)
      : {
        amount: budgetCap?.maxCostAmount === null
          ? null
          : (typeof budgetCap?.maxCostAmount === 'string' || typeof budgetCap?.maxCostAmount === 'number')
            ? budgetCap.maxCostAmount
            : null,
        currency: asNonEmptyString(budgetCap?.maxCostCurrency) ?? null,
      };
    const estCost = accounting && 'estimatedCost' in accounting
      ? readMoneyField(accounting.estimatedCost)
      : {
        amount: accounting?.estimatedCostAmount === null
          ? null
          : (typeof accounting?.estimatedCostAmount === 'string' || typeof accounting?.estimatedCostAmount === 'number')
            ? accounting.estimatedCostAmount
            : null,
        currency: asNonEmptyString(accounting?.estimatedCostCurrency) ?? null,
      };

    const maxActiveDurationMs = asFiniteNumber(budgetCap?.maxActiveDurationMs);
    const maxWallTimeSeconds = asFiniteNumber(budgetCap?.maxWallTimeSeconds)
      ?? (maxActiveDurationMs !== undefined ? maxActiveDurationMs / 1000 : null);

    const usedModelCalls = asFiniteNumber(accounting?.modelCalls) ?? asFiniteNumber(payload.usedModelCalls) ?? 0;
    const usedToolCalls = asFiniteNumber(accounting?.toolCalls) ?? asFiniteNumber(payload.usedToolCalls) ?? 0;
    const usedInputTokens = asFiniteNumber(consumed?.inputTokens) ?? asFiniteNumber(payload.usedInputTokens) ?? 0;
    const usedOutputTokens = asFiniteNumber(consumed?.outputTokens) ?? asFiniteNumber(payload.usedOutputTokens) ?? 0;
    const usedTotalTokens = asFiniteNumber(consumed?.totalTokens) ?? asFiniteNumber(payload.usedTotalTokens) ?? (usedInputTokens + usedOutputTokens);
    const elapsedMillis = asFiniteNumber(accounting?.activeDurationMs) ?? asFiniteNumber(payload.elapsedMillis) ?? 0;
    const turnCount = asFiniteNumber(accounting?.turnCount) ?? asFiniteNumber(payload.turnCount) ?? null;

    const maxModelCalls = budgetCap?.maxModelCalls === null ? null : (asFiniteNumber(budgetCap?.maxModelCalls) ?? null);
    const maxToolCalls = budgetCap?.maxToolCalls === null ? null : (asFiniteNumber(budgetCap?.maxToolCalls) ?? null);
    const maxTotalTokens = budgetCap?.maxTotalTokens === null ? null : (asFiniteNumber(budgetCap?.maxTotalTokens) ?? null);

    const maxCostNum = parseDecimalAmount(maxCost.amount);
    const estCostNum = parseDecimalAmount(estCost.amount);
    const exhausted = asBoolean(payload.exhausted) ?? Boolean(
      (maxModelCalls !== null && maxModelCalls > 0 && usedModelCalls >= maxModelCalls)
      || (maxToolCalls !== null && maxToolCalls > 0 && usedToolCalls >= maxToolCalls)
      || (maxTotalTokens !== null && maxTotalTokens > 0 && usedTotalTokens >= maxTotalTokens)
      || (maxWallTimeSeconds !== null && maxWallTimeSeconds > 0 && elapsedMillis / 1000 >= maxWallTimeSeconds)
      || (maxCostNum !== null && maxCostNum > 0 && estCostNum !== null && estCostNum >= maxCostNum),
    );

    return {
      maxModelCalls,
      maxToolCalls,
      maxTotalTokens,
      maxWallTimeSeconds,
      maxCostAmount: maxCost.amount,
      maxCostCurrency: maxCost.currency,
      usedModelCalls,
      usedToolCalls,
      usedInputTokens,
      usedOutputTokens,
      usedTotalTokens,
      elapsedMillis,
      estimatedCostAmount: estCost.amount,
      estimatedCostCurrency: estCost.currency,
      ...(turnCount !== null ? { turnCount } : {}),
      unknownUsagePresent: asBoolean(accounting?.unknownUsagePresent) ?? asBoolean(payload.unknownUsagePresent) ?? false,
      exhausted,
    };
  }

  // Legacy flat RunBudgetView shape.
  const hasFlatField = 'usedModelCalls' in payload || 'usedToolCalls' in payload || 'usedTotalTokens' in payload || 'maxModelCalls' in payload;
  if (!hasFlatField) return null;
  return {
    maxModelCalls: payload.maxModelCalls === null ? null : (asFiniteNumber(payload.maxModelCalls) ?? null),
    maxToolCalls: payload.maxToolCalls === null ? null : (asFiniteNumber(payload.maxToolCalls) ?? null),
    maxTotalTokens: payload.maxTotalTokens === null ? null : (asFiniteNumber(payload.maxTotalTokens) ?? null),
    maxWallTimeSeconds: payload.maxWallTimeSeconds === null ? null : (asFiniteNumber(payload.maxWallTimeSeconds) ?? null),
    maxCostAmount: payload.maxCostAmount === null
      ? null
      : (typeof payload.maxCostAmount === 'number' || typeof payload.maxCostAmount === 'string')
        ? payload.maxCostAmount
        : null,
    maxCostCurrency: asNonEmptyString(payload.maxCostCurrency) ?? null,
    usedModelCalls: asFiniteNumber(payload.usedModelCalls) ?? 0,
    usedToolCalls: asFiniteNumber(payload.usedToolCalls) ?? 0,
    usedInputTokens: asFiniteNumber(payload.usedInputTokens) ?? 0,
    usedOutputTokens: asFiniteNumber(payload.usedOutputTokens) ?? 0,
    usedTotalTokens: asFiniteNumber(payload.usedTotalTokens) ?? 0,
    elapsedMillis: asFiniteNumber(payload.elapsedMillis) ?? 0,
    estimatedCostAmount: payload.estimatedCostAmount === null
      ? null
      : (typeof payload.estimatedCostAmount === 'number' || typeof payload.estimatedCostAmount === 'string')
        ? payload.estimatedCostAmount
        : null,
    estimatedCostCurrency: asNonEmptyString(payload.estimatedCostCurrency) ?? null,
    ...(asFiniteNumber(payload.turnCount) !== undefined ? { turnCount: asFiniteNumber(payload.turnCount) } : {}),
    unknownUsagePresent: asBoolean(payload.unknownUsagePresent) ?? false,
    exhausted: asBoolean(payload.exhausted) ?? false,
  };
}

function normalizeModelName(model: unknown): string | undefined {
  if (typeof model === 'string' && model.trim()) return model.trim();
  if (isRecord(model)) return asNonEmptyString(model.model);
  return undefined;
}

function normalizeMessageRole(role: unknown): string | undefined {
  const normalized = asNonEmptyString(role)?.toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'tool_result') return 'tool';
  return normalized;
}

/**
 * Decodes one SSE JSON frame (either an `AgentEventWireCodec` envelope or a flat legacy event)
 * into a normalized `{ eventName, event }` tuple ready for reducers and `RunStreamManager`.
 */
export function decodeWireEvent(
  raw: unknown,
  fallbackEventName?: string,
  fallbackId?: string,
): DecodedWireEvent {
  if (!isRecord(raw)) {
    const eventName = fallbackEventName?.trim() || 'message';
    return {
      eventName,
      event: {
        type: eventName,
        ...(typeof raw === 'string' ? { text: raw } : {}),
      },
    };
  }

  const isEnvelope = isRecord(raw.payload) && (
    typeof raw.event === 'string'
    || 'journalCursor' in raw
    || 'liveSequence' in raw
    || isRecord(raw.runKey)
  );

  if (!isEnvelope) {
    // Legacy flat frame path: keep intact while still normalizing nested wire sub-objects if present.
    const eventName = asNonEmptyString(raw.type) ?? asNonEmptyString(raw.event) ?? fallbackEventName?.trim() ?? 'message';
    const event: AgentStreamEvent = { ...raw, type: eventName };
    if (isRecord(raw.suspension)) {
      const normalized = normalizeWireSuspensionBatch(raw.suspension, asNonEmptyString(raw.runId));
      if (normalized) event.suspension = normalized;
    }
    if (isRecord(raw.budget)) {
      const normalized = normalizeWireBudget(raw.budget);
      if (normalized) event.budget = normalized;
    }
    if (raw.streamEpoch !== undefined && raw.streamEpoch !== null) {
      event.streamEpoch = String(raw.streamEpoch);
    }
    if (eventName.toLowerCase() === 'run.outcome_unknown' && !asNonEmptyString(event.state)) {
      event.state = 'OUTCOME_UNKNOWN';
    }
    if ('deliveryMode' in raw && raw.deliveryMode !== undefined && raw.deliveryMode !== null) {
      event.deliveryMode = normalizeDeliveryMode(raw.deliveryMode);
    }
    return { eventName, event };
  }

  const payload = raw.payload as JsonRecord;
  const eventName = asNonEmptyString(raw.event) ?? asNonEmptyString(raw.type) ?? fallbackEventName?.trim() ?? 'message';
  const normalizedName = eventName.toLowerCase();

  const deliveryMode = normalizeDeliveryMode(raw.deliveryMode);
  const journalCursor = asFiniteNumber(raw.journalCursor);
  const liveSequence = asFiniteNumber(raw.liveSequence);
  const milestone = asBoolean(raw.milestone);
  const rawEpoch = raw.streamEpoch;
  const streamEpoch = rawEpoch !== undefined && rawEpoch !== null && String(rawEpoch).trim()
    ? String(rawEpoch).trim()
    : undefined;
  const runKey = normalizeWireRunKey(raw.runKey);

  const envelopeId = asNonEmptyString(raw.id) ?? asNonEmptyString(fallbackId);
  const cursor = normalizeDualCursor(envelopeId, streamEpoch)
    ?? (journalCursor !== undefined && streamEpoch
      ? formatDualCursor(journalCursor, streamEpoch, liveSequence ?? 0)
      : undefined);

  // Journal replay frames carry journalCursor with liveSequence=0; omit numeric `sequence`
  // so legacy single-sequence consumers cannot collapse consecutive replay frames onto 0.
  const isJournalCursorFrame = journalCursor !== undefined && (liveSequence === undefined || liveSequence === 0);
  const base: AgentStreamEvent = {
    type: eventName,
    deliveryMode,
    ...(cursor ? { cursor } : {}),
    ...(streamEpoch ? { streamEpoch } : {}),
    ...(liveSequence !== undefined ? { liveSequence } : {}),
    ...(liveSequence !== undefined && !isJournalCursorFrame ? { sequence: liveSequence } : {}),
    ...(journalCursor !== undefined ? { journalCursor } : {}),
    ...(milestone !== undefined ? { milestone } : {}),
    ...(runKey.sessionId ? { sessionId: runKey.sessionId } : {}),
    ...(runKey.runId ? { runId: runKey.runId } : {}),
    ...(asNonEmptyString(raw.createdAt) ? { timestamp: asNonEmptyString(raw.createdAt) } : {}),
    ...(asNonEmptyString(raw.entryId) ? { entryId: asNonEmptyString(raw.entryId) } : {}),
  };

  // Journal replay frames (milestone=true, liveSequence=0) often carry ID-only snapshots.
  const isJournalReplay = milestone === true && liveSequence === 0;
  let requiresSnapshotResync = false;

  switch (normalizedName) {
    case 'run.started': {
      return {
        eventName,
        event: {
          ...base,
          state: asNonEmptyString(payload.state) ?? 'RUNNING',
          ...(asNonEmptyString(payload.profileId) ? { profileId: asNonEmptyString(payload.profileId) } : {}),
        },
      };
    }

    case 'turn.started': {
      const model = normalizeModelName(payload.model);
      return {
        eventName,
        event: {
          ...base,
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
          ...(model ? { model } : {}),
        },
      };
    }

    case 'turn.end':
    case 'turn.completed': {
      return {
        eventName,
        event: {
          ...base,
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
        },
      };
    }

    case 'model.call_started':
    case 'model.started': {
      const modelObj = isRecord(payload.model) ? payload.model : null;
      return {
        eventName,
        event: {
          ...base,
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
          ...(asNonEmptyString(payload.attemptId) ? { attemptId: asNonEmptyString(payload.attemptId) } : {}),
          ...(normalizeModelName(payload.model) ? { model: normalizeModelName(payload.model) } : {}),
          ...(asNonEmptyString(modelObj?.provider) ? { provider: asNonEmptyString(modelObj?.provider) } : {}),
          ...(asNonEmptyString(modelObj?.api) ? { api: asNonEmptyString(modelObj?.api) } : {}),
        },
      };
    }

    case 'model.call_ended':
    case 'model.completed': {
      const err = extractErrorText(payload.error);
      return {
        eventName,
        event: {
          ...base,
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
          ...(asNonEmptyString(payload.attemptId) ? { attemptId: asNonEmptyString(payload.attemptId) } : {}),
          ...(normalizeModelName(payload.model) ? { model: normalizeModelName(payload.model) } : {}),
          ...(isRecord(payload.usage) ? { usage: payload.usage } : {}),
          ...(asFiniteNumber(payload.durationMs) !== undefined ? { durationMs: asFiniteNumber(payload.durationMs) } : {}),
          ...(err.message ? { error: err.message } : {}),
        },
      };
    }

    case 'message.start':
    case 'message.end': {
      const msg = isRecord(payload.message) ? payload.message : null;
      const role = normalizeMessageRole(msg?.role ?? payload.messageType);
      const text = msg ? extractContentText(msg.content) : asString(payload.text);
      const timestamp = asNonEmptyString(msg?.timestamp) ?? base.timestamp;
      return {
        eventName,
        event: {
          ...base,
          ...(role ? { messageType: role } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(timestamp ? { timestamp } : {}),
          ...(asNonEmptyString(msg?.toolCallId) ? { toolCallId: asNonEmptyString(msg?.toolCallId) } : {}),
          ...(asNonEmptyString(msg?.toolName) ? { toolName: asNonEmptyString(msg?.toolName) } : {}),
          ...(asBoolean(msg?.isError) !== undefined ? { isError: asBoolean(msg?.isError) } : {}),
          ...(asFiniteNumber(msg?.durationMs) !== undefined ? { durationMillis: asFiniteNumber(msg?.durationMs) } : {}),
        },
      };
    }

    case 'message.delta': {
      const deltaObj = isRecord(payload.delta) ? payload.delta : payload;
      const deltaType = asNonEmptyString(deltaObj.kind) ?? asNonEmptyString(deltaObj.deltaType);
      const toolCall = isRecord(deltaObj.toolCall) ? deltaObj.toolCall : null;
      const doneMessage = isRecord(deltaObj.message) ? deltaObj.message : null;
      const err = extractErrorText(deltaObj.error);
      return {
        eventName,
        event: {
          ...base,
          ...(deltaType ? { deltaType } : {}),
          ...(asString(deltaObj.delta) !== undefined ? { delta: asString(deltaObj.delta) } : {}),
          ...(asString(deltaObj.content) !== undefined ? { text: asString(deltaObj.content) } : {}),
          ...(doneMessage ? { text: extractContentText(doneMessage.content) } : {}),
          ...(asNonEmptyString(toolCall?.id ?? deltaObj.toolCallId)
            ? { toolCallId: asNonEmptyString(toolCall?.id ?? deltaObj.toolCallId) }
            : {}),
          ...(asNonEmptyString(toolCall?.name ?? deltaObj.toolName)
            ? { toolName: asNonEmptyString(toolCall?.name ?? deltaObj.toolName) }
            : {}),
          ...(toolCall?.arguments !== undefined ? { arguments: toolCall.arguments } : {}),
          ...(err.message ? { error: err.message } : {}),
          ...(err.code ? { errorCode: err.code } : {}),
        },
      };
    }

    case 'draft.reset': {
      return {
        eventName,
        event: {
          ...base,
          ...(asString(payload.reason) !== undefined ? { reason: asString(payload.reason) } : {}),
          ...(asNonEmptyString(payload.oldAttemptId) ? { oldAttemptId: asNonEmptyString(payload.oldAttemptId) } : {}),
          ...(asNonEmptyString(payload.newAttemptId) ? { newAttemptId: asNonEmptyString(payload.newAttemptId) } : {}),
        },
      };
    }

    case 'tool.start':
    case 'tool.started':
    case 'tool.execution_start': {
      if (isJournalReplay && !('arguments' in payload)) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          ...(asNonEmptyString(payload.toolCallId) ? { toolCallId: asNonEmptyString(payload.toolCallId) } : {}),
          ...(asNonEmptyString(payload.toolName) ? { toolName: asNonEmptyString(payload.toolName) } : {}),
          ...(asNonEmptyString(payload.executionKey) ? { executionKey: asNonEmptyString(payload.executionKey) } : {}),
          ...(asFiniteNumber(payload.attempt) !== undefined ? { attempt: asFiniteNumber(payload.attempt) } : {}),
          ...(payload.arguments !== undefined ? { arguments: payload.arguments } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'tool.update':
    case 'tool.progress':
    case 'tool.execution_update': {
      const partial = isRecord(payload.partial) ? payload.partial : null;
      const text = partial ? extractContentText(partial.content) : asString(payload.text);
      const details = partial ? partial.details : payload.details;
      return {
        eventName,
        event: {
          ...base,
          ...(asNonEmptyString(payload.toolCallId) ? { toolCallId: asNonEmptyString(payload.toolCallId) } : {}),
          ...(asNonEmptyString(payload.toolName) ? { toolName: asNonEmptyString(payload.toolName) } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(details !== undefined ? { details } : {}),
          ...(asBoolean(partial?.isError ?? payload.isError) !== undefined ? { isError: asBoolean(partial?.isError ?? payload.isError) } : {}),
          ...(asFiniteNumber(partial?.durationMs ?? payload.durationMillis) !== undefined
            ? { durationMillis: asFiniteNumber(partial?.durationMs ?? payload.durationMillis) }
            : {}),
        },
      };
    }

    case 'tool.end':
    case 'tool.completed':
    case 'tool.failed':
    case 'tool.execution_end': {
      const result = isRecord(payload.result) ? payload.result : null;
      const text = result ? extractContentText(result.content) : asString(payload.text);
      const details = result ? result.details : payload.details;
      const isError = asBoolean(result?.isError ?? payload.isError) ?? (normalizedName === 'tool.failed');
      return {
        eventName,
        event: {
          ...base,
          ...(asNonEmptyString(payload.toolCallId) ? { toolCallId: asNonEmptyString(payload.toolCallId) } : {}),
          ...(asNonEmptyString(payload.toolName) ? { toolName: asNonEmptyString(payload.toolName) } : {}),
          ...(asNonEmptyString(payload.executionKey) ? { executionKey: asNonEmptyString(payload.executionKey) } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(details !== undefined ? { details } : {}),
          isError,
          ...(asFiniteNumber(result?.durationMs ?? payload.durationMillis) !== undefined
            ? { durationMillis: asFiniteNumber(result?.durationMs ?? payload.durationMillis) }
            : {}),
        },
      };
    }

    case 'tool.outcome_unknown': {
      const batchId = asNonEmptyString(payload.batchId);
      const callIndex = asFiniteNumber(payload.callIndex);
      const toolCallId = asNonEmptyString(payload.toolCallId);
      const toolName = asNonEmptyString(payload.toolName);
      const executionKey = asNonEmptyString(payload.executionKey);
      const reason = asString(payload.reason);
      // Wire codec omits intentId, revision, argumentSummary, and ledgerRecord — resync authoritative RunSnapshot.
      const unknownOutcome: UnknownOutcome | undefined = isRecord(payload.unknownOutcome)
        ? payload.unknownOutcome as unknown as UnknownOutcome
        : undefined;
      if (!unknownOutcome) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          ...(batchId ? { batchId } : {}),
          ...(callIndex !== undefined ? { callIndex } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          ...(toolName ? { toolName } : {}),
          ...(executionKey ? { executionKey } : {}),
          ...(reason !== undefined ? { reason, errorMessage: reason } : {}),
          ...(unknownOutcome ? { unknownOutcome } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'tool.outcome_resolved': {
      const batchId = asNonEmptyString(payload.batchId);
      const callIndex = asFiniteNumber(payload.callIndex);
      const toolCallId = asNonEmptyString(payload.toolCallId);
      const disposition = asNonEmptyString(payload.disposition);
      const actor = asNonEmptyString(payload.actor);
      const reason = asString(payload.reason);
      // Always resync RunSnapshot after reconciliation to converge run state & remaining intents.
      return {
        eventName,
        event: {
          ...base,
          ...(batchId ? { batchId } : {}),
          ...(callIndex !== undefined ? { callIndex } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          ...(disposition ? { disposition } : {}),
          ...(actor ? { actor } : {}),
          ...(reason !== undefined ? { reason } : {}),
          requiresSnapshotResync: true,
        },
      };
    }

    case 'run.outcome_unknown': {
      const batchId = asNonEmptyString(payload.batchId);
      const toolCallIds = Array.isArray(payload.toolCallIds)
        ? payload.toolCallIds
          .map((id) => asNonEmptyString(id))
          .filter((id): id is string => Boolean(id))
        : undefined;
      const reason = asString(payload.reason);
      const errorCode = asNonEmptyString(payload.errorCode);
      const errorMessage = asNonEmptyString(payload.errorMessage) ?? reason;
      // Wire milestone omits full ledger/intent detail — resync authoritative RunSnapshot when absent.
      const unknownOutcome: UnknownOutcome | undefined = isRecord(payload.unknownOutcome)
        ? payload.unknownOutcome as unknown as UnknownOutcome
        : undefined;
      if (!unknownOutcome) requiresSnapshotResync = true;
      return {
        eventName: 'run.outcome_unknown',
        event: {
          ...base,
          state: 'OUTCOME_UNKNOWN',
          ...(batchId ? { batchId } : {}),
          ...(toolCallIds && toolCallIds.length > 0 ? { toolCallIds } : {}),
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(unknownOutcome ? { unknownOutcome } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'suspension.opened': {
      const batch = normalizeWireSuspensionBatch(payload.batch ?? payload.suspension, runKey.runId);
      if (!batch) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          state: 'SUSPENDED',
          ...(batch ? { suspension: batch, batchId: batch.batchId, revision: batch.revision } : {}),
          ...(asNonEmptyString(payload.batchId) ? { batchId: asNonEmptyString(payload.batchId) } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'suspension.item_resolved': {
      const batchId = asNonEmptyString(payload.batchId);
      const batchRevision = asFiniteNumber(payload.batchRevision);
      const suspensionItem = normalizeWireSuspensionItem(payload.item, base.timestamp);
      const fullBatch = normalizeWireSuspensionBatch(payload.batch ?? payload.suspension, runKey.runId);
      if (!fullBatch) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          ...(batchId ? { batchId } : {}),
          ...(batchRevision !== undefined ? { batchRevision } : {}),
          ...(suspensionItem ? { suspensionItem } : {}),
          ...(fullBatch ? { suspension: fullBatch } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'run.suspended': {
      const batchId = asNonEmptyString(payload.batchId);
      if (isJournalReplay || !batchId) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          state: 'SUSPENDED',
          ...(batchId ? { batchId } : {}),
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'run.paused': {
      return {
        eventName,
        event: {
          ...base,
          state: 'PAUSED',
          ...(asString(payload.reason) !== undefined ? { reason: asString(payload.reason) } : {}),
        },
      };
    }

    case 'run.resumed': {
      return {
        eventName,
        event: {
          ...base,
          state: 'RUNNING',
          ...(asString(payload.reason) !== undefined ? { reason: asString(payload.reason) } : {}),
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
        },
      };
    }

    case 'budget.updated': {
      const budget = normalizeWireBudget(payload);
      if (!budget) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          ...(budget ? { budget } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'context.usage_updated': {
      const usage = isRecord(payload.usage) ? payload.usage : payload;
      const estimateSource = asNonEmptyString(usage.estimateSource) ?? asNonEmptyString(usage.source);
      const effectiveInputTokens = asFiniteNumber(usage.effectiveInputTokens) ?? 0;
      const inputLimitTokens = asFiniteNumber(usage.inputLimitTokens) ?? asFiniteNumber(usage.contextWindowTokens) ?? 0;
      const utilizationRatio = asFiniteNumber(usage.utilizationRatio)
        ?? (inputLimitTokens > 0 ? effectiveInputTokens / inputLimitTokens : 0);
      return {
        eventName,
        event: {
          ...base,
          ...usage,
          ...(estimateSource ? { estimateSource } : {}),
          utilizationRatio,
        },
      };
    }

    case 'context.compaction_started': {
      return {
        eventName,
        event: {
          ...base,
          ...(asNonEmptyString(payload.trigger) ? { trigger: asNonEmptyString(payload.trigger) } : {}),
          ...(asFiniteNumber(payload.tokensBefore) !== undefined ? { tokensBefore: asFiniteNumber(payload.tokensBefore) } : {}),
        },
      };
    }

    case 'context.compaction_ended': {
      const outcome = isRecord(payload.outcome) ? payload.outcome : null;
      const outcomePayload = outcome && isRecord(outcome.payload) ? outcome.payload : null;
      const status = (asNonEmptyString(outcome?.status) ?? asNonEmptyString(payload.status))?.toUpperCase();
      const reason = asString(outcome?.reason) ?? asString(payload.reason);
      const normalizedOutName = status === 'SKIPPED'
        ? 'context.compaction_skipped'
        : status === 'FAILED'
          ? 'context.compaction_failed'
          : status === 'CANCELLED'
            ? 'context.compaction_cancelled'
            : eventName;
      if (isJournalReplay && !outcomePayload && (!status || status === 'APPLIED')) requiresSnapshotResync = true;
      return {
        eventName: normalizedOutName,
        event: {
          ...base,
          ...(asNonEmptyString(payload.trigger) ? { trigger: asNonEmptyString(payload.trigger) } : {}),
          ...(status ? { outcome: status } : {}),
          ...(reason ? { reason } : {}),
          ...(asString(outcomePayload?.summary) !== undefined ? { summary: asString(outcomePayload?.summary) } : {}),
          ...(asNonEmptyString(outcomePayload?.firstKeptEntryId) ? { firstKeptEntryId: asNonEmptyString(outcomePayload?.firstKeptEntryId) } : {}),
          ...(asFiniteNumber(outcomePayload?.tokensBefore) !== undefined ? { tokensBefore: asFiniteNumber(outcomePayload?.tokensBefore) } : {}),
          ...(asFiniteNumber(outcomePayload?.tokensAfter) !== undefined ? { tokensAfter: asFiniteNumber(outcomePayload?.tokensAfter) } : {}),
          ...(outcome?.durationMs !== undefined ? { details: { trigger: payload.trigger, durationMillis: outcome.durationMs } } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'guardrail.triggered': {
      const notice: GuardrailNotice = {
        stage: asNonEmptyString(payload.stage) ?? 'INPUT',
        guardrailName: asNonEmptyString(payload.guardrailName) ?? 'guardrail',
        action: asNonEmptyString(payload.action) ?? 'WARN',
        reason: asString(payload.reason) ?? '',
        excerpt: asString(payload.excerpt) ?? null,
        at: asNonEmptyString(payload.at)
          ?? asNonEmptyString(payload.occurredAt)
          ?? base.timestamp
          ?? new Date().toISOString(),
      };
      return {
        eventName,
        event: {
          ...base,
          guardrailNotice: notice,
          stage: notice.stage,
          guardrailName: notice.guardrailName,
          action: notice.action,
          reason: notice.reason,
          excerpt: notice.excerpt,
          at: notice.at,
        },
      };
    }

    case 'sub_run.event_forwarded': {
      const childRunKey = normalizeWireRunKey(payload.childRunKey);
      const summaryRaw = payload.summary ?? payload.summaryPayload;
      const summary = typeof summaryRaw === 'string'
        ? summaryRaw
        : summaryRaw !== undefined && summaryRaw !== null
          ? JSON.stringify(summaryRaw)
          : '';
      const liveEvent: SubRunLiveEvent = {
        childSessionId: asNonEmptyString(payload.childSessionId) ?? childRunKey.sessionId ?? '',
        childRunId: asNonEmptyString(payload.childRunId) ?? childRunKey.runId ?? '',
        eventType: asNonEmptyString(payload.eventType) ?? asNonEmptyString(payload.childEventType) ?? 'event',
        summary,
        at: asNonEmptyString(payload.at)
          ?? asNonEmptyString(payload.occurredAt)
          ?? base.timestamp
          ?? new Date().toISOString(),
      };
      return {
        eventName,
        event: {
          ...base,
          subRunLiveEvent: liveEvent,
          childSessionId: liveEvent.childSessionId,
          childRunId: liveEvent.childRunId,
          eventType: liveEvent.eventType,
          summary: liveEvent.summary,
          at: liveEvent.at,
        },
      };
    }

    case 'loop_guard.triggered': {
      const notice: LoopGuardNotice = {
        turnIndex: asFiniteNumber(payload.turnIndex) ?? 0,
        kind: asNonEmptyString(payload.kind) ?? 'LOOP_GUARD',
        reason: asString(payload.reason) ?? '',
        action: asString(payload.action) ?? '',
        at: base.timestamp ?? new Date().toISOString(),
      };
      return {
        eventName,
        event: {
          ...base,
          notice,
          turnIndex: notice.turnIndex,
          kind: notice.kind,
          reason: notice.reason,
          action: notice.action,
          at: notice.at,
        },
      };
    }

    case 'output.correction_requested': {
      return {
        eventName,
        event: {
          ...base,
          ...(asFiniteNumber(payload.turnIndex) !== undefined ? { turnIndex: asFiniteNumber(payload.turnIndex) } : {}),
          ...(asFiniteNumber(payload.attempt) !== undefined ? { attempt: asFiniteNumber(payload.attempt) } : {}),
          ...(asString(payload.reason) !== undefined ? { reason: asString(payload.reason) } : {}),
        },
      };
    }

    case 'sub_run.ended': {
      const childRunKey = normalizeWireRunKey(payload.childRunKey);
      const terminalState = asNonEmptyString(payload.terminalState);
      if (isJournalReplay && !childRunKey.runId) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          ...(childRunKey.sessionId ? { childSessionId: childRunKey.sessionId } : {}),
          ...(childRunKey.runId ? { childRunId: childRunKey.runId } : {}),
          ...(terminalState ? { terminalState, outcome: terminalState } : {}),
          ...(asNonEmptyString(payload.errorCode) ? { errorCode: asNonEmptyString(payload.errorCode) } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'run.completed': {
      const result = isRecord(payload.result) ? payload.result : null;
      const finalMessage = result && isRecord(result.finalMessage) ? result.finalMessage : null;
      const text = finalMessage ? extractContentText(finalMessage.content) : asString(payload.text);
      const budget = result && isRecord(result.accounting)
        ? normalizeWireBudget({ accounting: result.accounting })
        : undefined;
      if (isJournalReplay && !result) requiresSnapshotResync = true;
      return {
        eventName,
        event: {
          ...base,
          state: asNonEmptyString(result?.state) ?? 'COMPLETED',
          ...(text !== undefined ? { text } : {}),
          ...(budget ? { budget } : {}),
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }

    case 'run.failed': {
      const err = extractErrorText(payload.error);
      // Accept both live payloads (`terminalState`, `error`) and journal replay payloads
      // (`state`, `errorCode`, `errorMessage`) so CANCELLED replays never surface as failures.
      const terminalState = (
        asNonEmptyString(payload.terminalState)
        ?? asNonEmptyString(payload.state)
      )?.toUpperCase();
      const errorCode = err.code ?? asNonEmptyString(payload.errorCode);
      const errorMessage = err.message ?? asNonEmptyString(payload.errorMessage);
      const outName = terminalState === 'CANCELLED' ? 'run.cancelled' : eventName;
      return {
        eventName: outName,
        event: {
          ...base,
          state: terminalState ?? 'FAILED',
          ...(terminalState ? { terminalState } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { error: errorMessage, errorMessage } : {}),
        },
      };
    }

    case 'run.cancelled': {
      const err = extractErrorText(payload.error);
      const errorCode = err.code ?? asNonEmptyString(payload.errorCode);
      const reason = asString(payload.reason);
      const errorMessage = err.message ?? asNonEmptyString(payload.errorMessage) ?? reason;
      return {
        eventName: 'run.cancelled',
        event: {
          ...base,
          state: 'CANCELLED',
          terminalState: 'CANCELLED',
          ...(reason !== undefined ? { reason } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { error: errorMessage, errorMessage } : {}),
        },
      };
    }

    case 'stream.gap': {
      return {
        eventName,
        event: {
          ...base,
          ...(asString(payload.reason) ? { reason: asString(payload.reason) } : {}),
          requiresSnapshotResync: true,
        },
      };
    }

    default: {
      // Unknown or ID-only journal replay frame: preserve payload fields and flag resync when sparse.
      if (isJournalReplay && Object.keys(payload).length <= 2) {
        requiresSnapshotResync = true;
      }
      return {
        eventName,
        event: {
          ...payload,
          ...base,
          ...(requiresSnapshotResync ? { requiresSnapshotResync: true } : {}),
        },
      };
    }
  }
}
