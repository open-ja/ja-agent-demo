/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.session;

/**
 * Session display-title invariant shared by creation, rename, and first-prompt title inference.
 *
 * <p>This pure domain value has no Spring, JDBC, or transport dependency. Transport size validation
 * may reject earlier, but the domain remains authoritative for every application entry point.
 *
 * @author kongweiguang
 */
public record SessionTitle(String value) {
    public static final String DEFAULT = "New session";
    private static final int MAX_LENGTH = 255;
    private static final int INFERRED_MAX_CODE_POINTS = 48;

    /** Rejects blank and oversized persisted titles. */
    public SessionTitle {
        if (value == null) {
            throw new IllegalArgumentException("title must not be blank");
        }
        value = value.trim();
        if (value.isEmpty()) {
            throw new IllegalArgumentException("title must not be blank");
        }
        if (value.length() > MAX_LENGTH) {
            throw new IllegalArgumentException("title must be at most 255 characters");
        }
    }

    /** Returns the default for an omitted creation title, or validates an explicit one. */
    public static SessionTitle createOrDefault(String title) {
        return title == null || title.isBlank() ? new SessionTitle(DEFAULT) : required(title);
    }

    /** Validates a required rename title at the domain boundary. */
    public static SessionTitle required(String title) {
        return new SessionTitle(title);
    }

    /**
     * Infers a bounded single-line title without allowing a prompt to overwrite an explicit title.
     *
     * <p>The caller still owns the compare-and-set decision about whether the existing title is the
     * default; this factory only performs pure normalization and Unicode-safe truncation.
     */
    public static SessionTitle fromFirstPrompt(String prompt) {
        String normalized = prompt == null ? "" : prompt.replaceAll("\\s+", " ").trim();
        if (normalized.codePointCount(0, normalized.length()) > INFERRED_MAX_CODE_POINTS) {
            normalized = normalized.substring(
                    0, normalized.offsetByCodePoints(0, INFERRED_MAX_CODE_POINTS)) + "…";
        }
        return normalized.isEmpty() ? new SessionTitle(DEFAULT) : new SessionTitle(normalized);
    }
}
