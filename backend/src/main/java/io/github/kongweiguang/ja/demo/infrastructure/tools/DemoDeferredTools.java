/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure.tools;

import io.github.kongweiguang.ja.agent.tool.JaParam;
import io.github.kongweiguang.ja.agent.tool.JaTool;
import io.github.kongweiguang.ja.agent.tool.ReplayPolicy;
import io.github.kongweiguang.ja.ai.error.JaException;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import org.springframework.stereotype.Component;

/**
 * Representative read-only deferred tools demonstrating on-demand discovery via {@code tool_search}.
 *
 * <p>Kept separate from {@link DemoBackendTools} so eager core tools stay compact while operators
 * can inspect Eager vs. Deferred grouping in the Studio Capabilities Inspector and observe
 * {@code tool_search} dynamically unlocking these schemas without bloating initial prompt prefixes.
 *
 * @author kongweiguang
 */
@Component
public class DemoDeferredTools {

    /**
     * Looks up deterministic enterprise billing invoice details by invoice or order identifier.
     *
     * <p>Marked {@code deferred = true} so billing schemas only enter model context when a user
     * asks an invoice or finance question and the model invokes {@code tool_search}.
     */
    @JaTool(
            name = "lookup_invoice",
            description = "Look up enterprise billing invoice details, payment status, tax breakdown, and due date by invoice or order ID.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE,
            deferred = true,
            tags = {"billing", "finance"})
    public Map<String, Object> lookupInvoice(
            @JaParam(description = "Invoice or order identifier, e.g. INV-2026-8801 or ORD-20261221-1024")
            String invoiceId) {
        if (invoiceId == null || invoiceId.isBlank()) {
            throw JaException.invalidArgument("invoiceId must not be blank");
        }
        String normalized = invoiceId.strip();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("invoiceId", normalized);
        result.put("currency", "CNY");
        if ("INV-2026-8801".equalsIgnoreCase(normalized)
                || "ORD-20261221-1024".equalsIgnoreCase(normalized)) {
            result.put("status", "PAID");
            result.put("subtotal", "120.75");
            result.put("tax", "7.25");
            result.put("total", "128.00");
            result.put("issuedAt", "2026-12-21T02:15:00Z");
            result.put("dueDate", "2027-01-20");
            result.put("customerAccount", "ACC-ENT-1024");
            result.put("paymentMethod", "CORPORATE_TRANSFER");
            return result;
        }
        int hash = Math.floorMod(normalized.hashCode(), 900);
        BigDecimal subtotal = new BigDecimal(100 + hash).setScale(2);
        BigDecimal tax = subtotal.multiply(new BigDecimal("0.06"))
                .setScale(2, java.math.RoundingMode.HALF_UP);
        BigDecimal total = subtotal.add(tax).setScale(2);
        result.put("status", hash % 5 == 0 ? "PENDING" : "PAID");
        result.put("subtotal", subtotal.toPlainString());
        result.put("tax", tax.toPlainString());
        result.put("total", total.toPlainString());
        result.put("issuedAt", "2026-12-20T08:00:00Z");
        result.put("dueDate", "2027-01-19");
        result.put("customerAccount", "ACC-ENT-" + (1000 + hash));
        result.put("paymentMethod", "ORIGINAL_PAYMENT");
        return result;
    }

    /**
     * Inspects deterministic operational health metrics for a named backend microservice.
     *
     * <p>Deferred behind {@code ops}/{@code health}/{@code monitoring} tags so routine customer
     * chats never pay prompt-token overhead for service-mesh telemetry schemas.
     */
    @JaTool(
            name = "inspect_service_health",
            description = "Inspect operational health, p95 latency, error rate, and replica readiness for a backend microservice.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE,
            deferred = true,
            tags = {"ops", "health", "monitoring"})
    public Map<String, Object> inspectServiceHealth(
            @JaParam(description = "Backend service name such as order-api, payment-gateway, or inventory-sync")
            String serviceName) {
        if (serviceName == null || serviceName.isBlank()) {
            throw JaException.invalidArgument("serviceName must not be blank");
        }
        String normalized = serviceName.strip().toLowerCase(Locale.ROOT);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("serviceName", normalized);
        result.put("checkedAt", Instant.now().toString());
        result.put("region", "cn-east-1");
        if ("payment-gateway".equals(normalized)) {
            result.put("status", "DEGRADED");
            result.put("readyReplicas", 3);
            result.put("desiredReplicas", 4);
            result.put("p95LatencyMs", 412);
            result.put("errorRatePercent", "1.42");
            result.put("activeAlert", "Elevated upstream settlement timeout");
            return result;
        }
        if ("order-api".equals(normalized)) {
            result.put("status", "HEALTHY");
            result.put("readyReplicas", 6);
            result.put("desiredReplicas", 6);
            result.put("p95LatencyMs", 38);
            result.put("errorRatePercent", "0.04");
            result.put("activeAlert", null);
            return result;
        }
        int hash = Math.floorMod(normalized.hashCode(), 100);
        boolean degraded = hash >= 85;
        result.put("status", degraded ? "DEGRADED" : "HEALTHY");
        result.put("readyReplicas", degraded ? 2 : 3);
        result.put("desiredReplicas", 3);
        result.put("p95LatencyMs", 25 + hash * 2);
        result.put("errorRatePercent", degraded ? "0.95" : "0.05");
        result.put("activeAlert", degraded ? "Transient retry spike detected" : null);
        return result;
    }

    /**
     * Retrieves deterministic customer support ticket status and SLA risk by ticket identifier.
     *
     * <p>Deferred behind {@code support}/{@code crm} tags to demonstrate multi-domain enterprise
     * tool discovery without crowding the baseline agent toolset.
     */
    @JaTool(
            name = "query_support_ticket",
            description = "Retrieve customer support ticket details, priority, SLA breach risk, assigned queue, and recent notes.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE,
            deferred = true,
            tags = {"support", "crm"})
    public Map<String, Object> querySupportTicket(
            @JaParam(description = "Support ticket identifier, e.g. TKT-2026-4092") String ticketId) {
        if (ticketId == null || ticketId.isBlank()) {
            throw JaException.invalidArgument("ticketId must not be blank");
        }
        String normalized = ticketId.strip();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("ticketId", normalized);
        if ("TKT-2026-4092".equalsIgnoreCase(normalized)) {
            result.put("status", "IN_PROGRESS");
            result.put("priority", "HIGH");
            result.put("queue", "tier2-billing-ops");
            result.put("customerTier", "GOLD");
            result.put("subject", "Invoice tax breakdown discrepancy on ORD-20261221-1024");
            result.put("slaStatus", "WITHIN_TARGET");
            result.put("updatedAt", "2026-12-22T06:30:00Z");
            return result;
        }
        int hash = Math.floorMod(normalized.hashCode(), 100);
        result.put("status", hash % 3 == 0 ? "OPEN" : "IN_PROGRESS");
        result.put("priority", hash % 4 == 0 ? "HIGH" : "NORMAL");
        result.put("queue", hash % 2 == 0 ? "tier1-support" : "tier2-enterprise");
        result.put("customerTier", hash % 2 == 0 ? "GOLD" : "STANDARD");
        result.put("subject", "Customer inquiry for " + normalized);
        result.put("slaStatus", hash > 80 ? "AT_RISK" : "WITHIN_TARGET");
        result.put("updatedAt", "2026-12-22T05:00:00Z");
        return result;
    }

    /**
     * Looks up deterministic enterprise SLA response targets and escalation rules by customer tier.
     *
     * <p>Deferred behind {@code policy}/{@code compliance} tags so compliance handbooks are loaded
     * strictly on demand.
     */
    @JaTool(
            name = "get_sla_policy",
            description = "Look up enterprise SLA response targets, resolution windows, escalation paths, and compliance rules by customer tier.",
            readOnly = true,
            concurrencySafe = true,
            replayPolicy = ReplayPolicy.SAFE,
            deferred = true,
            tags = {"policy", "compliance"})
    public Map<String, Object> getSlaPolicy(
            @JaParam(description = "Customer tier or policy category, e.g. ENTERPRISE, GOLD, or STANDARD")
            String tier) {
        if (tier == null || tier.isBlank()) {
            throw JaException.invalidArgument("tier must not be blank");
        }
        String normalized = tier.strip().toUpperCase(Locale.ROOT);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("tier", normalized);
        switch (normalized) {
            case "ENTERPRISE" -> {
                result.put("firstResponseMinutes", 15);
                result.put("resolutionHours", 4);
                result.put("uptimeTargetPercent", "99.99");
                result.put("escalationChannel", "dedicated-tam-oncall");
                result.put("complianceStandard", "SOC2-TYPE2 / ISO-27001");
            }
            case "GOLD" -> {
                result.put("firstResponseMinutes", 30);
                result.put("resolutionHours", 8);
                result.put("uptimeTargetPercent", "99.95");
                result.put("escalationChannel", "tier2-priority-queue");
                result.put("complianceStandard", "SOC2-TYPE2");
            }
            default -> {
                result.put("firstResponseMinutes", 240);
                result.put("resolutionHours", 24);
                result.put("uptimeTargetPercent", "99.90");
                result.put("escalationChannel", "standard-support-queue");
                result.put("complianceStandard", "STANDARD");
            }
        }
        return result;
    }
}
