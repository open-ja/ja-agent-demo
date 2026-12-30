/* SPDX-License-Identifier: Apache-2.0 */

/**
 * Pure parser for built-in `tool_search` arguments and discovery results.
 *
 * Supports both live SSE structured `details` (`{ discoveredTools: [...] }`) and persisted
 * plain-text tool messages emitted by `ToolSearchTool` (`Loaded N tool(s)...\n- name: summary`
 * or `No matching deferred tools found for query: ...`). Kept free of DOM/React imports so
 * Node's native TS test runner executes unit tests directly.
 *
 * @author kongweiguang
 */

export interface ToolSearchSummary {
  query: string | null;
  limit?: number;
  discoveredTools: string[];
  toolDescriptions: Record<string, string>;
  noMatches: boolean;
}

const TOOL_SEARCH_NAME = 'tool_search';
const NO_MATCH_QUERY_REGEX = /no matching deferred tools found for query:\s*([\s\S]+)$/i;
const NO_MATCH_GENERIC_REGEX = /(?:no matching (?:deferred )?tools|loaded\s+0\s+tool|未找到匹配|没有匹配)/i;
const BULLET_TOOL_REGEX = /^\s*[-*•]\s+([A-Za-z0-9_.:/-]+)(?:\s*[:：]\s*(.+))?$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
  }
  return undefined;
}

/** Parses JSON object text defensively without throwing on plain prose or partial streams. */
function tryParseJsonObject(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Appends unique non-empty tool names while preserving original discovery order. */
function addUniqueTool(target: string[], seen: Set<string>, rawName: unknown): void {
  const name = asNonEmptyString(rawName);
  if (!name || seen.has(name)) return;
  seen.add(name);
  target.push(name);
}

/**
 * Extracts structured `discoveredTools` from top-level or nested `details` / `result` containers.
 * Returns `null` when no explicit `discoveredTools` array key exists on the object.
 */
function extractStructuredDiscoveredTools(record: Record<string, unknown>): string[] | null {
  const candidates: unknown[] = [record.discoveredTools];
  if (isPlainRecord(record.details)) {
    candidates.push(record.details.discoveredTools);
  }
  if (isPlainRecord(record.result)) {
    candidates.push(record.result.discoveredTools);
  }
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const names: string[] = [];
    const seen = new Set<string>();
    for (const item of candidate) {
      if (typeof item === 'string') {
        addUniqueTool(names, seen, item);
      } else if (isPlainRecord(item)) {
        addUniqueTool(names, seen, item.name ?? item.toolName);
      }
    }
    return names;
  }
  return null;
}

/**
 * Extracts structured `summaries` (`toolName -> summary`) emitted by `ToolSearchTool`
 * from top-level or nested `details` / `result` containers.
 */
function extractStructuredToolSummaries(record: Record<string, unknown>): Record<string, string> {
  const descriptions: Record<string, string> = {};
  const candidates: unknown[] = [record.summaries];
  if (isPlainRecord(record.details)) {
    candidates.push(record.details.summaries);
  }
  if (isPlainRecord(record.result)) {
    candidates.push(record.result.summaries);
  }
  for (const candidate of candidates) {
    if (!isPlainRecord(candidate)) continue;
    for (const [rawName, rawSummary] of Object.entries(candidate)) {
      const toolName = asNonEmptyString(rawName);
      const summary = asNonEmptyString(rawSummary);
      if (toolName && summary && !(toolName in descriptions)) {
        descriptions[toolName] = summary;
      }
    }
  }
  return descriptions;
}

interface TextExtraction {
  tools: string[];
  descriptions: Record<string, string>;
  noMatches: boolean;
  inferredQuery: string | null;
}

/** Parses `ToolSearchTool`'s canonical line-per-tool summary and empty-result messages. */
function extractFromResultText(text: string): TextExtraction {
  const tools: string[] = [];
  const seen = new Set<string>();
  const descriptions: Record<string, string> = {};
  let inferredQuery: string | null = null;

  const trimmed = text.trim();
  const noMatchWithQuery = NO_MATCH_QUERY_REGEX.exec(trimmed);
  if (noMatchWithQuery) {
    inferredQuery = asNonEmptyString(noMatchWithQuery[1]);
    return { tools, descriptions, noMatches: true, inferredQuery };
  }

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const match = BULLET_TOOL_REGEX.exec(rawLine);
    if (!match) continue;
    const toolName = asNonEmptyString(match[1]);
    if (!toolName) continue;
    addUniqueTool(tools, seen, toolName);
    const description = asNonEmptyString(match[2]);
    if (description && !(toolName in descriptions)) {
      descriptions[toolName] = description;
    }
  }

  const noMatches = tools.length === 0 && NO_MATCH_GENERIC_REGEX.test(trimmed);
  return { tools, descriptions, noMatches, inferredQuery };
}

/** Identifies whether a tool call belongs to Ja's built-in deferred tool discovery tool. */
export function isToolSearchCall(name: string | undefined | null): boolean {
  return typeof name === 'string' && name.trim().toLowerCase() === TOOL_SEARCH_NAME;
}

/**
 * Extracts normalized search query, optional limit, discovered tool names, optional descriptions,
 * and empty-match status from a `tool_search` call's arguments and result payload.
 */
export function parseToolSearchCall(args: unknown, result: unknown): ToolSearchSummary {
  const parsedArgs = tryParseJsonObject(args);
  let query = parsedArgs ? asNonEmptyString(parsedArgs.query) : null;
  const limit = parsedArgs ? parsePositiveInt(parsedArgs.limit) : undefined;

  const discoveredTools: string[] = [];
  const seen = new Set<string>();
  const toolDescriptions: Record<string, string> = {};
  let noMatches = false;

  if (result !== null && result !== undefined) {
    const structuredRecord = tryParseJsonObject(result);
    if (structuredRecord) {
      const structuredNames = extractStructuredDiscoveredTools(structuredRecord);
      if (structuredNames !== null) {
        for (const name of structuredNames) {
          addUniqueTool(discoveredTools, seen, name);
        }
        if (structuredNames.length === 0) {
          noMatches = true;
        }
      }
      const structuredSummaries = extractStructuredToolSummaries(structuredRecord);
      for (const [name, desc] of Object.entries(structuredSummaries)) {
        if (!(name in toolDescriptions)) {
          toolDescriptions[name] = desc;
        }
      }
      if (!query) {
        query = asNonEmptyString(structuredRecord.query);
      }
      const embeddedText = asNonEmptyString(structuredRecord.text)
        ?? asNonEmptyString(structuredRecord.content)
        ?? asNonEmptyString(structuredRecord.summary);
      if (embeddedText) {
        const fromText = extractFromResultText(embeddedText);
        for (const name of fromText.tools) {
          addUniqueTool(discoveredTools, seen, name);
        }
        Object.assign(toolDescriptions, fromText.descriptions);
        if (!query && fromText.inferredQuery) {
          query = fromText.inferredQuery;
        }
        if (discoveredTools.length === 0 && fromText.noMatches) {
          noMatches = true;
        }
      }
    } else if (typeof result === 'string' && result.trim()) {
      const fromText = extractFromResultText(result);
      for (const name of fromText.tools) {
        addUniqueTool(discoveredTools, seen, name);
      }
      Object.assign(toolDescriptions, fromText.descriptions);
      if (!query && fromText.inferredQuery) {
        query = fromText.inferredQuery;
      }
      noMatches = fromText.noMatches;
    }
  }

  if (discoveredTools.length > 0) {
    noMatches = false;
  }

  return {
    query,
    ...(limit !== undefined ? { limit } : {}),
    discoveredTools,
    toolDescriptions,
    noMatches,
  };
}
