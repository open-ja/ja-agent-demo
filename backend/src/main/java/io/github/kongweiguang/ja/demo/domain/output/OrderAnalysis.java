/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.output;

import java.math.BigDecimal;
import java.util.List;

/**
 * Structured order anomaly analysis exposed as a validated output-contract record.
 *
 * @author kongweiguang
 * @param orderId order identifier
 * @param status observed or recommended order status
 * @param amount order amount with exact decimal precision
 * @param risks identified anomaly or risk descriptions
 */
public record OrderAnalysis(
        String orderId,
        String status,
        BigDecimal amount,
        List<String> risks) {
}
