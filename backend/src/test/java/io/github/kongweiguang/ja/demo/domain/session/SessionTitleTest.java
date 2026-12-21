/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;

/**
 * Boundary tests for the pure session-title domain invariant.
 *
 * @author kongweiguang
 */
class SessionTitleTest {
    /** Verifies defaulting, trimming, required rename values, and the persisted length bound. */
    @Test
    void creationAndRenameRulesAreConsistent() {
        assertThat(SessionTitle.createOrDefault(null).value()).isEqualTo(SessionTitle.DEFAULT);
        assertThat(SessionTitle.createOrDefault(" ").value()).isEqualTo(SessionTitle.DEFAULT);
        assertThat(SessionTitle.required("  renamed  ").value()).isEqualTo("renamed");
        assertThatThrownBy(() -> SessionTitle.required(" "))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("blank");
        assertThatThrownBy(() -> SessionTitle.required("x".repeat(256)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("255");
    }

    /** Verifies whitespace normalization and Unicode-safe first-prompt truncation. */
    @Test
    void inferredTitleNormalizesWhitespaceAndDoesNotSplitSurrogatePairs() {
        assertThat(SessionTitle.fromFirstPrompt("  first\n second\t ").value())
                .isEqualTo("first second");
        String title = SessionTitle.fromFirstPrompt("😀".repeat(60)).value();
        assertThat(title.endsWith("…")).isTrue();
        assertThat(title.codePointCount(0, title.length())).isEqualTo(49);
        assertThat(title.substring(0, title.length() - 1)).isEqualTo("😀".repeat(48));
    }
}
