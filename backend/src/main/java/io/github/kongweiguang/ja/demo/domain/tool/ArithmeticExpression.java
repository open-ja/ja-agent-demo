/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.tool;

import io.github.kongweiguang.ja.ai.domain.error.JaException;
import java.math.BigDecimal;
import java.math.MathContext;

/**
 * Bounded recursive-descent arithmetic evaluator with no script-engine or reflection backdoor.
 *
 * <p>Only decimal literals, parentheses, unary signs, and {@code + - * /} are accepted. The domain
 * object is stateless and thread-safe; each evaluation gets an isolated parser cursor.
 *
 * @author kongweiguang
 */
public final class ArithmeticExpression {
    private static final int MAX_EXPRESSION_LENGTH = 256;

    /** Prevents instantiation of this static domain service. */
    private ArithmeticExpression() {
    }

    /** Evaluates one complete expression or throws a safe invalid-argument domain error. */
    public static BigDecimal evaluate(String expression) {
        return new ExpressionParser(expression).parse();
    }

    /** Mutable cursor confined to one evaluation call. */
    private static final class ExpressionParser {
        private final String input;
        private int index;

        /** Captures a bounded expression and rejects null or excessive input before parsing. */
        private ExpressionParser(String input) {
            if (input == null || input.isBlank()) {
                throw JaException.invalidArgument("expression must not be blank");
            }
            if (input.length() > MAX_EXPRESSION_LENGTH) {
                throw JaException.invalidArgument("expression is too long");
            }
            this.input = input;
        }

        /** Parses the complete input and rejects trailing or malformed tokens. */
        private BigDecimal parse() {
            BigDecimal result = parseExpression();
            skipWhitespace();
            if (index != input.length()) {
                throw error("Unexpected character at position " + index);
            }
            return result;
        }

        /** Parses addition and subtraction, the lowest-precedence operators. */
        private BigDecimal parseExpression() {
            BigDecimal value = parseTerm();
            while (true) {
                skipWhitespace();
                if (consume('+')) {
                    value = value.add(parseTerm());
                } else if (consume('-')) {
                    value = value.subtract(parseTerm());
                } else {
                    return value;
                }
            }
        }

        /** Parses multiplication and division with decimal128 division semantics. */
        private BigDecimal parseTerm() {
            BigDecimal value = parseUnary();
            while (true) {
                skipWhitespace();
                if (consume('*')) {
                    value = value.multiply(parseUnary());
                } else if (consume('/')) {
                    BigDecimal divisor = parseUnary();
                    if (divisor.compareTo(BigDecimal.ZERO) == 0) {
                        throw error("Division by zero");
                    }
                    value = value.divide(divisor, MathContext.DECIMAL128);
                } else {
                    return value;
                }
            }
        }

        /** Parses unary plus and minus without permitting implicit multiplication. */
        private BigDecimal parseUnary() {
            skipWhitespace();
            if (consume('+')) {
                return parseUnary();
            }
            if (consume('-')) {
                return parseUnary().negate();
            }
            return parsePrimary();
        }

        /** Parses a parenthesized expression or an unsigned decimal literal. */
        private BigDecimal parsePrimary() {
            skipWhitespace();
            if (consume('(')) {
                BigDecimal value = parseExpression();
                skipWhitespace();
                if (!consume(')')) {
                    throw error("Missing closing parenthesis");
                }
                return value;
            }
            return parseNumber();
        }

        /** Parses a decimal literal while rejecting exponents, identifiers, and malformed dots. */
        private BigDecimal parseNumber() {
            skipWhitespace();
            int start = index;
            boolean digits = false;
            while (index < input.length() && Character.isDigit(input.charAt(index))) {
                digits = true;
                index++;
            }
            if (index < input.length() && input.charAt(index) == '.') {
                index++;
                while (index < input.length() && Character.isDigit(input.charAt(index))) {
                    digits = true;
                    index++;
                }
            }
            if (!digits) {
                throw error("Expected a decimal number at position " + start);
            }
            try {
                return new BigDecimal(input.substring(start, index));
            } catch (NumberFormatException error) {
                throw error("Invalid decimal number");
            }
        }

        /** Consumes one expected character after the caller has handled whitespace. */
        private boolean consume(char expected) {
            if (index < input.length() && input.charAt(index) == expected) {
                index++;
                return true;
            }
            return false;
        }

        /** Advances over ordinary whitespace only. */
        private void skipWhitespace() {
            while (index < input.length() && Character.isWhitespace(input.charAt(index))) {
                index++;
            }
        }

        /** Creates a client-safe parse error without echoing the complete expression. */
        private JaException error(String message) {
            return JaException.invalidArgument(message);
        }
    }
}
