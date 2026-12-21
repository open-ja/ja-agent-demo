/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.ai.domain.error.SensitiveDataSanitizer;

/**
 * Single web-boundary redaction and Unicode-safe clipping policy for diagnostic text.
 *
 * @author kongweiguang
 */
final class SafeText {
    /** Prevents instantiation of this utility holder. */
    private SafeText() {
    }

    /** Redacts credential-shaped values and clips diagnostic text by code point. */
    static String clean(String value, int maximumCodePoints) {
        if (value == null || value.isBlank()) {
            return "Request could not be processed";
        }
        String safe = SensitiveDataSanitizer.sanitize(value);
        if (safe.codePointCount(0, safe.length()) <= maximumCodePoints) {
            return safe;
        }
        return safe.substring(0, safe.offsetByCodePoints(0, maximumCodePoints)) + "…";
    }
}
