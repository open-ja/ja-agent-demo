/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.tool;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.math.BigDecimal;
import org.junit.jupiter.api.Test;

/**
 * Security and precedence tests for the script-free arithmetic domain evaluator.
 *
 * @author kongweiguang
 */
class ArithmeticExpressionTest {
    /** Verifies precedence, parentheses, unary signs, decimal division, and whitespace. */
    @Test
    void evaluatesOnlyDefinedArithmeticSemantics() {
        assertThat(ArithmeticExpression.evaluate("(10 + 5) * 2 / 3").compareTo(new BigDecimal("10")))
                .isZero();
        assertThat(ArithmeticExpression.evaluate("1 + 2 * 3").compareTo(new BigDecimal("7")))
                .isZero();
        assertThat(ArithmeticExpression.evaluate("-(2 + 3) * 4").compareTo(new BigDecimal("-20")))
                .isZero();
        assertThat(ArithmeticExpression.evaluate(" 1 / 8 ").compareTo(new BigDecimal("0.125")))
                .isZero();
    }

    /** Verifies injection, malformed input, division by zero, and size bounds are rejected. */
    @Test
    void rejectsInjectionMalformedInputAndResourceBoundViolations() {
        assertThatThrownBy(() -> ArithmeticExpression.evaluate("1 / 0"))
                .hasMessageContaining("Division by zero");
        assertThatThrownBy(() -> ArithmeticExpression.evaluate("2;System.exit(0)"))
                .hasMessageContaining("Unexpected character");
        assertThatThrownBy(() -> ArithmeticExpression.evaluate("2(3)"))
                .hasMessageContaining("Unexpected character");
        assertThatThrownBy(() -> ArithmeticExpression.evaluate("1 +"))
                .hasMessageContaining("Expected a decimal number");
        assertThatThrownBy(() -> ArithmeticExpression.evaluate("1e3"))
                .hasMessageContaining("Unexpected character");
        assertThatThrownBy(() -> ArithmeticExpression.evaluate(" "))
                .hasMessageContaining("blank");
        assertThatThrownBy(() -> ArithmeticExpression.evaluate("1".repeat(257)))
                .hasMessageContaining("too long");
    }
}
