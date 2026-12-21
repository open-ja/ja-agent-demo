/**
 * P1-02C: Credential scope identity for unsaved API keys.
 *
 * An unsaved API key is only valid for the exact backend destination it was entered under.
 * Changing `provider`, `api`, or the effective normalized `endpoint` origin invalidates the
 * key — the secret must never be silently forwarded to a different destination. Same-scope
 * edits (model, maxTurns, toolExecutionMode, temperature, …) preserve the unsaved key.
 */

export interface CredentialScopeDraft {
  provider: string;
  api: string;
  endpoint: string;
}

/**
 * Resolves the effective normalized origin used for credential-scope comparison.
 *
 * When `endpoint` is non-empty, its URL origin (protocol + host + port) is the scope identity.
 * When `endpoint` is empty, the provider/api pair forms a canonical key — so switching provider
 * with an empty endpoint (e.g. magpie → openai) DOES change the scope even though both
 * endpoints are blank.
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
  // Empty endpoint: the backend resolves the destination from provider/api. Use a canonical
  // key so a provider or api change is detected even when both endpoints are blank.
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
