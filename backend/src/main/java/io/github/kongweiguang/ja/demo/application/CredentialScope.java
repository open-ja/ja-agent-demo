/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import java.util.Locale;
import java.util.Objects;

/**
 * Immutable exact credential boundary: (provider, api, normalizedOrigin, credentialId).
 *
 * <p>A manual secret is valid only for the exact scope it was stored under. Switching provider,
 * API protocol, endpoint origin (including effective port), or credential id invalidates any
 * previously saved explicit credential unless a replacement key is supplied in the same request.
 * This prevents cross-protocol or cross-origin secret leakage.
 *
 * @author kongweiguang
 */
public record CredentialScope(
        String provider,
        String api,
        String normalizedOrigin,
        String credentialId) {

    /** Normalizes and validates every scope component at the boundary. */
    public CredentialScope {
        provider = normalize(provider, "provider");
        api = normalize(api, "api");
        normalizedOrigin = normalizedOrigin == null
                ? null
                : normalizedOrigin.trim().toLowerCase(Locale.ROOT);
        credentialId = normalizePreservingCase(credentialId, "credentialId");
    }

    /** Builds a scope from a live runtime route and its resolved normalized origin. */
    public static CredentialScope of(RuntimeConfig config, String normalizedOrigin) {
        Objects.requireNonNull(config, "config");
        return new CredentialScope(
                config.provider(), config.api(), normalizedOrigin, config.credentialId());
    }

    /** Returns whether this scope exactly matches another, including null origin equality. */
    public boolean matches(CredentialScope other) {
        return other != null && equals(other);
    }

    /** Returns a diagnostic form that never includes credential material. */
    @Override
    public String toString() {
        return "CredentialScope(provider=" + provider
                + ", api=" + api
                + ", origin=" + normalizedOrigin
                + ", credentialId=" + credentialId + ")";
    }

    /** Normalizes one required lowercase scope component. */
    private static String normalize(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must not be blank");
        }
        return value.trim().toLowerCase(Locale.ROOT);
    }

    /**
     * Trims and validates the credential id while preserving its exact case.
     *
     * <p>{@link RuntimeConfig} preserves {@code credentialId} case and credential lookup uses
     * exact {@link Objects#equals} comparison, so lowercasing here would silently break the
     * match between a stored manual secret's scope and the active route's scope.
     */
    private static String normalizePreservingCase(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must not be blank");
        }
        return value.trim();
    }
}
