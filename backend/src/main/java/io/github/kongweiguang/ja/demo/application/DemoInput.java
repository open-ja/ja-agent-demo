/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

/**
 * Shared application-boundary validation for identifiers, prompt text, and idempotency keys.
 *
 * @author kongweiguang
 */
final class DemoInput {
    /** Prevents instantiation of this validation holder. */
    private DemoInput() {
    }

    /** Validates an optional idempotency key before it reaches the core session boundary. */
    static String normalizeOperationKey(String operationKey) {
        if (operationKey == null) {
            return null;
        }
        if (operationKey.isBlank()) {
            throw new IllegalArgumentException("operationKey must not be blank");
        }
        if (operationKey.length() > 256) {
            throw new IllegalArgumentException("operationKey is too long");
        }
        return operationKey;
    }

    /** Validates a required bounded request identifier. */
    static String requireId(String value, String field) {
        return requireText(value, field, 128);
    }

    /** Validates required text and applies a conservative transport boundary. */
    static String requireText(String value, String field, int maximumLength) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must not be blank");
        }
        String trimmed = value.trim();
        if (trimmed.length() > maximumLength) {
            throw new IllegalArgumentException(field + " is too long");
        }
        return trimmed;
    }
}
