/**
 * P1-02C: Credential scope identity for unsaved API keys.
 *
 * An unsaved API key is only valid for the exact backend destination and authentication mode
 * it was entered under. Changing `provider`, `api`, the effective normalized `endpoint` origin,
 * or `authenticationMode` (`API_KEY` <-> `ANONYMOUS`) invalidates the key — secrets must never
 * be silently forwarded to a different destination. Same-scope edits (model, maxTurns,
 * toolExecutionMode, …) preserve the unsaved key.
 */

import { defaultEndpoint } from './providerCatalog.ts';

export interface CredentialScopeDraft {
  provider: string;
  api: string;
  endpoint: string;
  authenticationMode?: string;
}

/** Normalizes auth mode strings into the two canonical credential-scope values. */
function normalizeAuthModeForScope(value: string | undefined): 'API_KEY' | 'ANONYMOUS' {
  return typeof value === 'string' && value.trim().toUpperCase() === 'ANONYMOUS'
    ? 'ANONYMOUS'
    : 'API_KEY';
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
    normalizeAuthModeForScope(draft.authenticationMode),
  ].join('|');
}

/**
 * Returns true when the unsaved API key must be cleared because the credential destination
 * identity or authentication mode changed between `prev` and `next`.
 */
export function shouldClearUnsavedApiKey(prev: CredentialScopeDraft, next: CredentialScopeDraft): boolean {
  return buildCredentialScopeKey(prev) !== buildCredentialScopeKey(next);
}
