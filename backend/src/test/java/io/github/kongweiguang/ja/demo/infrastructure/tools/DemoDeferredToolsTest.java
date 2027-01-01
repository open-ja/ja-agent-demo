/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure.tools;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ReplayPolicy;
import io.github.kongweiguang.ja.agent.tool.internal.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.ai.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.error.JaException;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * Unit tests verifying the four representative deferred tools scanned by {@link ReflectiveToolRegistrar}.
 *
 * @author kongweiguang
 */
class DemoDeferredToolsTest {

    /** Verifies all four tools declare deferred discovery, safe read-only flags, and exact tags. */
    @Test
    void scansAllFourDeferredToolsWithExpectedFlagsAndTags() {
        DemoDeferredTools bean = new DemoDeferredTools();
        List<AgentTool> scanned = ReflectiveToolRegistrar.shared().scan(bean);

        assertThat(scanned)
                .extracting(tool -> tool.definition().name())
                .containsExactlyInAnyOrder(
                        "lookup_invoice",
                        "inspect_service_health",
                        "query_support_ticket",
                        "get_sla_policy");

        for (AgentTool tool : scanned) {
            assertThat(tool.flags().deferred()).isTrue();
            assertThat(tool.flags().readOnly()).isTrue();
            assertThat(tool.flags().concurrencySafe()).isTrue();
            assertThat(tool.flags().requiresApproval()).isFalse();
            assertThat(tool.flags().replayPolicy()).isEqualTo(ReplayPolicy.SAFE);
        }

        assertThat(requireTool(scanned, "lookup_invoice").flags().tags())
                .containsExactlyInAnyOrder("billing", "finance");
        assertThat(requireTool(scanned, "inspect_service_health").flags().tags())
                .containsExactlyInAnyOrder("ops", "health", "monitoring");
        assertThat(requireTool(scanned, "query_support_ticket").flags().tags())
                .containsExactlyInAnyOrder("support", "crm");
        assertThat(requireTool(scanned, "get_sla_policy").flags().tags())
                .containsExactlyInAnyOrder("policy", "compliance");
    }

    /** Verifies deterministic read-only outputs and blank-input validation across all four tools. */
    @Test
    void deferredToolsReturnDeterministicDataAndRejectBlankInputs() {
        DemoDeferredTools tools = new DemoDeferredTools();

        Map<String, Object> invoice = tools.lookupInvoice("INV-2026-8801");
        assertThat(invoice)
                .containsEntry("invoiceId", "INV-2026-8801")
                .containsEntry("status", "PAID")
                .containsEntry("total", "128.00")
                .containsEntry("currency", "CNY");

        Map<String, Object> health = tools.inspectServiceHealth("payment-gateway");
        assertThat(health)
                .containsEntry("serviceName", "payment-gateway")
                .containsEntry("status", "DEGRADED")
                .containsEntry("p95LatencyMs", 412);

        Map<String, Object> ticket = tools.querySupportTicket("TKT-2026-4092");
        assertThat(ticket)
                .containsEntry("ticketId", "TKT-2026-4092")
                .containsEntry("priority", "HIGH")
                .containsEntry("queue", "tier2-billing-ops");

        Map<String, Object> sla = tools.getSlaPolicy("enterprise");
        assertThat(sla)
                .containsEntry("tier", "ENTERPRISE")
                .containsEntry("firstResponseMinutes", 15)
                .containsEntry("uptimeTargetPercent", "99.99");

        assertInvalidArg(() -> tools.lookupInvoice("  "));
        assertInvalidArg(() -> tools.inspectServiceHealth(""));
        assertInvalidArg(() -> tools.querySupportTicket(null));
        assertInvalidArg(() -> tools.getSlaPolicy(" "));
    }

    private static AgentTool requireTool(List<AgentTool> tools, String name) {
        return tools.stream()
                .filter(tool -> name.equals(tool.definition().name()))
                .findFirst()
                .orElseThrow();
    }

    private static void assertInvalidArg(Runnable action) {
        assertThatThrownBy(action::run)
                .isInstanceOf(JaException.class)
                .extracting(error -> ((JaException) error).errorCode())
                .isEqualTo(JaErrorCode.INVALID_ARGUMENT);
    }
}
