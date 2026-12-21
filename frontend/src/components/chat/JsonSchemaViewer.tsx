import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Braces, Check, Copy } from 'lucide-react';
import { cn, copyText } from '../../lib/utils';

interface JsonSchemaViewerProps {
  schema: Record<string, unknown> | null | undefined;
  className?: string;
}

interface SchemaField {
  name: string;
  type: string;
  required: boolean;
  detail?: string;
}

type CopyState = 'idle' | 'copied' | 'error';

const jsonTokenPattern = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;

/** Guards schema traversal so malformed or missing user schemas never throw in the viewer. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Produces a compact type label for a schema node, including array item and enum hints. */
function schemaTypeLabel(schema: Record<string, unknown>): string {
  const type = schema.type;
  if (typeof type === 'string') {
    if (type === 'array' && isRecord(schema.items)) {
      return `array<${schemaTypeLabel(schema.items)}>`;
    }
    return type;
  }
  if (Array.isArray(type)) {
    const labels = type.filter((item): item is string => typeof item === 'string');
    return labels.length ? labels.join(' | ') : 'any';
  }
  if (typeof schema.$ref === 'string') {
    return schema.$ref.split('/').pop() || 'ref';
  }
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return schema.enum.map((item) => JSON.stringify(item)).join(' | ');
  }
  if (isRecord(schema.properties)) return 'object';
  if (schema.items !== undefined) return 'array';
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) return 'union';
  return 'any';
}

/** Extracts top-level property pills so required fields stand out before reading raw JSON. */
function extractSchemaFields(schema: Record<string, unknown>): SchemaField[] {
  if (!isRecord(schema.properties)) return [];
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );
  return Object.entries(schema.properties).map(([name, value]) => {
    const fieldSchema = isRecord(value) ? value : {};
    const details: string[] = [];
    if (typeof fieldSchema.description === 'string' && fieldSchema.description.trim()) {
      details.push(fieldSchema.description.trim());
    }
    if (typeof fieldSchema.format === 'string') details.push(`format: ${fieldSchema.format}`);
    if (fieldSchema.default !== undefined) details.push(`default: ${JSON.stringify(fieldSchema.default)}`);
    return {
      name,
      type: schemaTypeLabel(fieldSchema),
      required: required.has(name),
      detail: details.length ? details.join(' · ') : undefined,
    };
  });
}

/** Tokenizes JSON for readable monospace highlighting without pulling in a heavy highlighter. */
function highlightJson(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(jsonTokenPattern)) {
    const index = match.index ?? 0;
    if (index > cursor) nodes.push(text.slice(cursor, index));
    const [full, stringToken, colon, numberToken, literalToken] = match;
    if (stringToken !== undefined) {
      if (colon !== undefined) {
        nodes.push(<span key={key++} className="text-accent">{stringToken}</span>);
        nodes.push(<span key={key++} className="text-faint">{colon}</span>);
      } else {
        nodes.push(<span key={key++} className="text-success">{stringToken}</span>);
      }
    } else if (numberToken !== undefined) {
      nodes.push(<span key={key++} className="text-warning">{numberToken}</span>);
    } else if (literalToken !== undefined) {
      nodes.push(<span key={key++} className="text-cyan">{literalToken}</span>);
    }
    cursor = index + full.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

/** Renders a JSON Schema with field summary pills, highlighted source and clipboard copy. */
export function JsonSchemaViewer({ schema, className }: JsonSchemaViewerProps) {
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const formatted = useMemo(() => (schema ? JSON.stringify(schema, null, 2) : ''), [schema]);
  const fields = useMemo(() => (schema ? extractSchemaFields(schema) : []), [schema]);
  const requiredCount = fields.filter((field) => field.required).length;
  const optionalCount = fields.length - requiredCount;

  if (!schema) {
    return (
      <div className={cn('rounded-xl border border-line/80 bg-subtle/40 px-3 py-3 text-xs text-muted', className)}>
        未提供 JSON Schema
      </div>
    );
  }

  async function handleCopy(): Promise<void> {
    if (!formatted) return;
    try {
      await copyText(formatted);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopyState('idle');
    }, 1800);
  }

  return (
    <div className={cn('overflow-hidden rounded-xl border border-line/80 bg-surface', className)}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 bg-subtle/50 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Braces className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="text-[11px] font-semibold text-ink">JSON Schema</span>
          <span className="rounded-md bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted">{schemaTypeLabel(schema)}</span>
          {requiredCount > 0 && (
            <span className="rounded-md bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success">
              {requiredCount} 必填
            </span>
          )}
          {optionalCount > 0 && (
            <span className="rounded-md bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-muted">
              {optionalCount} 可选
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={cn(
            'flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            copyState === 'copied'
              ? 'text-success'
              : copyState === 'error'
                ? 'text-danger'
                : 'text-muted hover:bg-subtle hover:text-ink',
          )}
          aria-label="复制 JSON Schema"
        >
          {copyState === 'copied' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copyState === 'copied' ? '已复制' : copyState === 'error' ? '复制失败' : '复制 Schema'}
        </button>
      </header>

      {fields.length > 0 && (
        <div className="flex flex-wrap gap-1.5 border-b border-line/70 bg-subtle/30 px-3 py-2">
          {fields.map((field) => (
            <span
              key={field.name}
              title={field.detail}
              aria-label={`${field.name}: ${field.type}，${field.required ? '必填' : '可选'}`}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-4',
                field.required
                  ? 'border-accent/25 bg-accent/[0.06] text-accent'
                  : 'border-line/80 bg-surface text-muted',
              )}
            >
              {field.required && <span className="text-danger" aria-hidden="true">*</span>}
              <span className="font-medium">{field.name}</span>
              <span className="text-faint">{field.type}</span>
              {!field.required && <span className="text-[9px] text-faint">可选</span>}
            </span>
          ))}
        </div>
      )}

      <div className="max-h-72 overflow-auto bg-subtle/20 p-3">
        <pre className="whitespace-pre font-mono text-[11px] leading-5 text-ink">{highlightJson(formatted)}</pre>
      </div>
    </div>
  );
}
