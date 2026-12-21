/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.output;

import java.util.List;

/**
 * Structured code-review result exposed as a validated output-contract record.
 *
 * @author kongweiguang
 * @param issues observed defects or risks
 * @param improvements concrete improvement suggestions
 * @param conclusion concise review verdict
 */
public record CodeReviewReport(
        List<String> issues,
        List<String> improvements,
        String conclusion) {
}
