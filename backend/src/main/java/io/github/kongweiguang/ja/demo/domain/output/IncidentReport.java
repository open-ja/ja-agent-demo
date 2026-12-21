/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.output;

import java.util.List;

/**
 * Structured incident analysis result exposed as a validated output-contract record.
 *
 * @author kongweiguang
 * @param title short incident title
 * @param severity incident severity label
 * @param findings concrete observed findings
 * @param suggestions suggested remediation steps
 */
public record IncidentReport(
        String title,
        String severity,
        List<String> findings,
        List<String> suggestions) {
}
