/**
 * P1-02C: Credential scope identity for unsaved API keys.
 *
 * An unsaved API key is only valid for the exact backend destination it was entered under.
 * Changing `provider`, `api`, or the effective normalized `endpoint` origin invalidates the
 * key — the secret must never be silently forwarded to a different destination. Same-scope
 * edits (model, maxTurns, toolExecutionMode, temperature, …) preserve the unsaved key.
 */

import { defaultEndpoint } from './endpointPreview.ts';

export interface CredentialScopeDraft {
  provider: string;
  api: string;
  endpoint: string;
}

/**
 * Resolves the effective normalized origin used for credential-scope comparison.
 *
 * A blank endpoint resolves through the same protocol/provider defaults as the backend, so a
 * blank endpoint and its effective default URL normalize to the exact same origin. Unknown
 * custom providers without a default keep a canonical fallback key so scope changes still clear.
 */
export function normalizeOriginForScope(endpoint: string, provider: string, api: string): string {
  const trimmed = endpoint.trim();
  if (trimmed) {
    try {
      return new URL(trimmed).origin;
    } catch {
      return trimmed;
    }
  }
  try {
    const effective = defaultEndpoint(provider, api);
    if (effective) {
      try {
        return new URL(effective).origin;
      } catch {
        return effective;
      }
    }
  } catch {
    // Custom provider with blank endpoint: fall through to a canonical scope key.
  }
  return `builtin:${provider.trim().toLowerCase()}:${api.trim().toLowerCase()}`;
}

/** Builds a stable scope key from a form draft for equality comparison. */
export function buildCredentialScopeKey(draft: CredentialScopeDraft): string {
  return [
    draft.provider.trim().toLowerCase(),
    draft.api.trim().toLowerCase(),
    normalizeOriginForScope(draft.endpoint, draft.provider, draft.api),
  ].join('|');
}

/**
 * Returns true when the unsaved API key must be cleared because the credential destination
 * identity changed between `prev` and `next`. Same-scope field edits return false.
 */
export function shouldClearUnsavedApiKey(prev: CredentialScopeDraft, next: CredentialScopeDraft): boolean {
  return buildCredentialScopeKey(prev) !== buildCredentialScopeKey(next);
}
