/**
 * Pure dynamic schema parser and validator for Ja 1.0.0 `ask_user` (`INPUT`) suspension forms.
 * Strictly whitelists safe input controls (text, number, select/enum, radio, multi-select, boolean)
 * so arbitrary schemas can never inject unsafe UI elements.
 *
 * @author kongweiguang
 */

export type SuspensionFieldKind = 'text' | 'textarea' | 'number' | 'select' | 'radio' | 'multiselect' | 'boolean';

export interface SuspensionFieldOption {
  value: string;
  label: string;
}

export interface SuspensionFormField {
  key: string;
  label: string;
  description?: string;
  kind: SuspensionFieldKind;
  required: boolean;
  placeholder?: string;
  defaultValue?: unknown;
  options: SuspensionFieldOption[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  integerOnly?: boolean;
}

export interface SuspensionValidationResult {
  valid: boolean;
  errors: Record<string, string>;
  firstErrorKey: string | null;
  normalizedValues: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeOptions(rawEnum: unknown, rawLabels?: unknown): SuspensionFieldOption[] {
  if (!Array.isArray(rawEnum)) return [];
  const labelMap = isRecord(rawLabels) ? rawLabels : null;
  return rawEnum
    .filter((item) => item !== null && item !== undefined)
    .map((item) => {
      const value = String(item);
      const customLabel = labelMap?.[value];
      return { value, label: typeof customLabel === 'string' && customLabel.trim() ? customLabel.trim() : value };
    });
}

function detectFieldKind(prop: Record<string, unknown>): SuspensionFieldKind {
  const widget = typeof prop['x-widget'] === 'string'
    ? prop['x-widget'].trim().toLowerCase()
    : typeof prop.widget === 'string'
      ? prop.widget.trim().toLowerCase()
      : '';
  const type = typeof prop.type === 'string' ? prop.type.trim().toLowerCase() : 'string';

  if (type === 'boolean') return 'boolean';
  if (type === 'number' || type === 'integer') return 'number';
  if (type === 'array') {
    const items = isRecord(prop.items) ? prop.items : null;
    if (items && Array.isArray(items.enum) && items.enum.length > 0) return 'multiselect';
    return 'textarea';
  }
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    if (widget === 'radio' || prop.enum.length <= 3) {
      return widget === 'select' ? 'select' : 'radio';
    }
    return 'select';
  }
  if (widget === 'textarea' || prop.format === 'multiline' || (typeof prop.maxLength === 'number' && prop.maxLength > 200)) {
    return 'textarea';
  }
  return 'text';
}

/**
 * Extracts ordered, whitelisted form field descriptors from a JSON Schema object.
 * Unsupported property shapes safely fall back to plain text input.
 */
export function parseSuspensionInputSchema(schema: Record<string, unknown> | null | undefined): SuspensionFormField[] {
  if (!isRecord(schema)) return [];
  const properties = isRecord(schema.properties) ? schema.properties : null;
  if (!properties) return [];

  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  return Object.entries(properties).map(([key, rawProp]) => {
    const prop = isRecord(rawProp) ? rawProp : {};
    const kind = detectFieldKind(prop);
    const items = isRecord(prop.items) ? prop.items : null;
    const rawEnum = kind === 'multiselect' ? items?.enum : prop.enum;
    const options = normalizeOptions(rawEnum, prop['x-enumLabels'] ?? items?.['x-enumLabels']);
    const title = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : key;
    const description = typeof prop.description === 'string' && prop.description.trim()
      ? prop.description.trim()
      : undefined;
    const placeholder = typeof prop.placeholder === 'string' && prop.placeholder.trim()
      ? prop.placeholder.trim()
      : undefined;

    return {
      key,
      label: title,
      description,
      kind,
      required: requiredSet.has(key),
      placeholder,
      defaultValue: prop.default,
      options,
      min: typeof prop.minimum === 'number' && Number.isFinite(prop.minimum) ? prop.minimum : undefined,
      max: typeof prop.maximum === 'number' && Number.isFinite(prop.maximum) ? prop.maximum : undefined,
      minLength: typeof prop.minLength === 'number' && Number.isFinite(prop.minLength) ? prop.minLength : undefined,
      maxLength: typeof prop.maxLength === 'number' && Number.isFinite(prop.maxLength) ? prop.maxLength : undefined,
      integerOnly: typeof prop.type === 'string' && prop.type.trim().toLowerCase() === 'integer',
    };
  });
}

/** Builds initial controlled draft values for an `ask_user` form using schema defaults when present. */
export function initialSuspensionFormValues(fields: SuspensionFormField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      values[field.key] = field.defaultValue;
    } else if (field.kind === 'multiselect') {
      values[field.key] = [];
    } else if (field.kind === 'boolean') {
      values[field.key] = false;
    } else {
      values[field.key] = '';
    }
  }
  return values;
}

/**
 * Validates user input against whitelisted field constraints and produces normalized wire values.
 * Returns `firstErrorKey` so the form component can immediately focus the offending control.
 */
export function validateSuspensionForm(
  fields: SuspensionFormField[],
  values: Record<string, unknown>,
): SuspensionValidationResult {
  const errors: Record<string, string> = {};
  const normalizedValues: Record<string, unknown> = {};
  let firstErrorKey: string | null = null;

  const recordError = (key: string, message: string): void => {
    if (!errors[key]) {
      errors[key] = message;
      if (firstErrorKey === null) firstErrorKey = key;
    }
  };

  for (const field of fields) {
    const raw = values[field.key];

    if (field.kind === 'boolean') {
      const boolVal = Boolean(raw);
      normalizedValues[field.key] = boolVal;
      continue;
    }

    if (field.kind === 'multiselect') {
      const selected = Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
      if (field.required && selected.length === 0) {
        recordError(field.key, `请至少选择一项「${field.label}」`);
      } else if (field.options.length > 0) {
        const allowed = new Set(field.options.map((opt) => opt.value));
        const invalid = selected.find((item) => !allowed.has(item));
        if (invalid) recordError(field.key, `「${field.label}」包含无效选项：${invalid}`);
      }
      normalizedValues[field.key] = selected;
      continue;
    }

    if (field.kind === 'number') {
      const text = raw === null || raw === undefined ? '' : String(raw).trim();
      if (!text) {
        if (field.required) recordError(field.key, `请填写「${field.label}」`);
        continue;
      }
      const num = Number(text);
      if (!Number.isFinite(num)) {
        recordError(field.key, `「${field.label}」必须是有效数字`);
        continue;
      }
      if (field.integerOnly && !Number.isInteger(num)) {
        recordError(field.key, `「${field.label}」必须是整数`);
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        recordError(field.key, `「${field.label}」不能小于 ${field.min}`);
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        recordError(field.key, `「${field.label}」不能大于 ${field.max}`);
        continue;
      }
      normalizedValues[field.key] = num;
      continue;
    }

    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    if (!text) {
      if (field.required) recordError(field.key, `请填写「${field.label}」`);
      continue;
    }
    if ((field.kind === 'select' || field.kind === 'radio') && field.options.length > 0) {
      const allowed = new Set(field.options.map((opt) => opt.value));
      if (!allowed.has(text)) {
        recordError(field.key, `「${field.label}」必须从给定选项中选择`);
        continue;
      }
    }
    if (field.minLength !== undefined && text.length < field.minLength) {
      recordError(field.key, `「${field.label}」长度不能少于 ${field.minLength} 个字符`);
      continue;
    }
    if (field.maxLength !== undefined && text.length > field.maxLength) {
      recordError(field.key, `「${field.label}」长度不能超过 ${field.maxLength} 个字符`);
      continue;
    }
    normalizedValues[field.key] = text;
  }

  return {
    valid: firstErrorKey === null,
    errors,
    firstErrorKey,
    normalizedValues,
  };
}
