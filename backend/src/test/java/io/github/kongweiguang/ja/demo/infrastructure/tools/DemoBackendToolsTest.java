/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure.tools;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ReplayPolicy;
import io.github.kongweiguang.ja.agent.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.tool.ToolOutcomeUnknownException;
import io.github.kongweiguang.ja.agent.tool.internal.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.ai.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.json.JsonMaps;
import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/**
 * Verification tests for the Ja 1.0 tenant-scoped refund ledger and demo backend tools.
 *
 * @author kongweiguang
 */
class DemoBackendToolsTest {
    /** Verifies ledger recording, per-order counts, snapshots, and test cleanup. */
    @Test
    void ledgerRecordsImmutableRefundsAndCountsPerOrder() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoRefundLedger.RefundRecord first =
                ledger.record("ORD-1", new BigDecimal("12.50"), "damaged");
        ledger.record("ORD-2", new BigDecimal("5.00"), "duplicate");

        assertThat(first.orderId()).isEqualTo("ORD-1");
        assertThat(first.amount()).isEqualByComparingTo("12.50");
        assertThat(first.reason()).isEqualTo("damaged");
        assertThat(first.timestamp()).isNotNull();
        assertThat(first.executionKey()).isNotBlank();
        assertThat(ledger.totalCount()).isEqualTo(2);
        assertThat(ledger.countForOrder("ORD-1")).isEqualTo(1);
        assertThat(ledger.countForOrder("ORD-2")).isEqualTo(1);
        assertThat(ledger.countForOrder("missing")).isZero();
        assertThat(ledger.records()).hasSize(2);

        ledger.clear();
        assertThat(ledger.totalCount()).isZero();
        assertThat(ledger.records()).isEmpty();
    }

    /** Verifies concurrent recordings never lose updates and remain visible as one snapshot. */
    @Test
    void ledgerIsThreadSafeUnderConcurrentRefunds() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        int threads = 8;
        int perThread = 10;
        ExecutorService executor = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        try {
            for (int thread = 0; thread < threads; thread++) {
                int index = thread;
                executor.submit(() -> {
                    try {
                        start.await(5, TimeUnit.SECONDS);
                        for (int item = 0; item < perThread; item++) {
                            ledger.record(
                                    "ORD-" + index,
                                    new BigDecimal("1.00"),
                                    "batch-" + item);
                        }
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                    } finally {
                        done.countDown();
                    }
                });
            }
            start.countDown();
            assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            executor.shutdownNow();
        }
        assertThat(ledger.totalCount()).isEqualTo(threads * perThread);
        assertThat(ledger.records()).hasSize(threads * perThread);
        assertThat(ledger.countForOrder("ORD-0")).isEqualTo(perThread);
    }

    /**
     * Verifies concurrent retries sharing a tenant-scoped {@link SessionKey} and {@code executionKey}
     * produce one voucher while rejecting mutated parameters with {@code SUSPENSION_CONFLICT}.
     */
    @Test
    void ledgerDeduplicatesConcurrentRetriesBySessionKeyAndExecutionKey() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        SessionKey sessionKey = new SessionKey("tenant-a", "user-1", "session-1");
        int threads = 8;
        ExecutorService executor = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        List<DemoRefundLedger.RefundRecord> results = new CopyOnWriteArrayList<>();
        try {
            for (int index = 0; index < threads; index++) {
                executor.submit(() -> {
                    try {
                        start.await(5, TimeUnit.SECONDS);
                        results.add(ledger.record(
                                sessionKey, "exec-1", "call-1", "ORD-1",
                                new BigDecimal("12.50"), "damaged"));
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                    } finally {
                        done.countDown();
                    }
                });
            }
            start.countDown();
            assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            executor.shutdownNow();
        }

        assertThat(ledger.totalCount()).isEqualTo(1);
        assertThat(results).hasSize(threads);
        DemoRefundLedger.RefundRecord first = results.getFirst();
        assertThat(results).allSatisfy(record -> assertThat(record).isSameAs(first));
        assertThat(ledger.findByExecutionKey(sessionKey, "exec-1")).containsSame(first);
        assertThat(ledger.findByToolCall(sessionKey, "call-1")).containsSame(first);
        assertThat(ledger.findByExecutionKey(new SessionKey("tenant-b", "user-1", "session-1"), "exec-1"))
                .isEmpty();

        assertThatThrownBy(() -> ledger.record(
                sessionKey, "exec-1", "call-1", "ORD-1", new BigDecimal("99.00"), "damaged"))
                .isInstanceOf(JaException.class)
                .extracting(error -> ((JaException) error).errorCode())
                .isEqualTo(JaErrorCode.SUSPENSION_CONFLICT);
        assertThat(ledger.totalCount()).isEqualTo(1);
    }

    /** Verifies JDBC durability keeps tenant-scoped exactly-once identity across restarts. */
    @Test
    void ledgerPersistsIdempotentRefundAcrossRestart() {
        DriverManagerDataSource dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:refund_ledger_" + UUID.randomUUID()
                        + ";DB_CLOSE_DELAY=-1;MODE=PostgreSQL",
                "sa",
                "");
        SessionKey tenantA = new SessionKey("tenant-a", "user-1", "session-1");
        SessionKey tenantB = new SessionKey("tenant-b", "user-1", "session-1");
        DemoRefundLedger first = new DemoRefundLedger(dataSource);
        DemoRefundLedger.RefundRecord original = first.record(
                tenantA, "exec-9", "call-9", "ORD-9",
                new BigDecimal("12.50"), "damaged", "store_credit");
        assertThat(original.refundMethod()).isEqualTo("STORE_CREDIT");
        assertThat(first.totalCount()).isEqualTo(1);

        DemoRefundLedger restarted = new DemoRefundLedger(dataSource);
        assertThat(restarted.totalCount()).isEqualTo(1);
        DemoRefundLedger.RefundRecord repeated = restarted.record(
                tenantA, "exec-9", "call-9", "ORD-9",
                new BigDecimal("12.50"), "damaged", "STORE_CREDIT");

        assertThat(repeated).isEqualTo(original);
        assertThat(repeated.refundMethod()).isEqualTo("STORE_CREDIT");
        assertThat(restarted.findByExecutionKey(tenantA, "exec-9")).contains(repeated);
        assertThat(restarted.findByToolCall(tenantA, "call-9")).contains(repeated);
        assertThat(restarted.findByExecutionKey(tenantB, "exec-9")).isEmpty();
        assertThat(restarted.countForOrder(tenantA, "ORD-9")).isEqualTo(1);
        assertThat(restarted.countForOrder(tenantB, "ORD-9")).isZero();
        assertThat(restarted.countForSession(tenantA)).isEqualTo(1);
        assertThat(restarted.countForSession(tenantB)).isZero();
        assertThat(restarted.totalCount()).isEqualTo(1);

        // Same executionKey in a separate tenant partition is completely isolated.
        restarted.record(tenantB, "exec-9", "call-9", "ORD-9", new BigDecimal("20.00"), "other");
        assertThat(restarted.countForSession(tenantA)).isEqualTo(1);
        assertThat(restarted.countForSession(tenantB)).isEqualTo(1);
        assertThat(restarted.totalCount()).isEqualTo(2);

        assertThatThrownBy(() -> restarted.record(
                tenantA, "exec-9", "call-9", "ORD-9",
                new BigDecimal("99.00"), "damaged", "STORE_CREDIT"))
                .isInstanceOf(JaException.class)
                .extracting(error -> ((JaException) error).errorCode())
                .isEqualTo(JaErrorCode.SUSPENSION_CONFLICT);

        assertThatThrownBy(() -> restarted.record(
                tenantA, "exec-9", "call-9", "ORD-9",
                new BigDecimal("12.50"), "damaged", "ORIGINAL_PAYMENT"))
                .isInstanceOf(JaException.class)
                .extracting(error -> ((JaException) error).errorCode())
                .isEqualTo(JaErrorCode.SUSPENSION_CONFLICT);
    }

    /** Verifies scanned annotations expose canonical Ja 1.0 tool names and replay policies. */
    @Test
    void refundOrderRequiresApprovalAndExposesCanonicalTools() {
        DemoBackendTools tools = new DemoBackendTools(null, new DemoRefundLedger());
        List<AgentTool> scanned = ReflectiveToolRegistrar.shared().scan(tools);

        List<String> names = scanned.stream()
                .map(tool -> tool.definition().name())
                .toList();
        assertThat(names)
                .containsExactlyInAnyOrder(
                        "system_time",
                        "calculate",
                        "server_metrics",
                        "knowledge_search",
                        "query_order",
                        "check_inventory",
                        "batch_diagnostic_job",
                        "generate_large_report",
                        "refund_order");

        AgentTool refund = requireTool(scanned, "refund_order");
        assertThat(refund.flags().requiresApproval()).isTrue();
        assertThat(refund.flags().readOnly()).isFalse();
        assertThat(refund.flags().concurrencySafe()).isFalse();
        assertThat(refund.flags().replayPolicy()).isEqualTo(ReplayPolicy.NEVER);

        AgentTool queryOrder = requireTool(scanned, "query_order");
        assertThat(queryOrder.flags().readOnly()).isTrue();
        assertThat(queryOrder.flags().concurrencySafe()).isTrue();
        assertThat(queryOrder.flags().replayPolicy()).isEqualTo(ReplayPolicy.SAFE);
        assertThat(JsonMaps.getObject(queryOrder.definition().parameters(), "properties").containsKey("context"))
                .isFalse();

        AgentTool inventory = requireTool(scanned, "check_inventory");
        assertThat(inventory.flags().requiresApproval()).isFalse();
        assertThat(inventory.flags().readOnly()).isTrue();
        assertThat(inventory.flags().concurrencySafe()).isTrue();
    }

    /** Verifies refund_order records one voucher and serializes amount as a plain decimal string. */
    @Test
    void refundOrderRecordsLedgerEntryAndPlainStringAmount() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        Map<String, Object> result = tools.refundOrder(
                "ORD-20261221-1024", new BigDecimal("128.00"), "Duplicate charge");

        assertThat(result.get("status")).isEqualTo("REFUNDED");
        assertThat(result.get("orderId")).isEqualTo("ORD-20261221-1024");
        assertThat(result.get("amount")).isEqualTo("128.00");
        assertThat(result.get("reason")).isEqualTo("Duplicate charge");
        assertThat(result.get("executionKey")).asString().isNotBlank();
        assertThat(result.get("ledgerCountForOrder")).isEqualTo(1);
        assertThat(result.get("sessionLedgerCount")).isEqualTo(1);
        assertThat(result).doesNotContainKey("totalLedgerCount");
        assertThat((String) result.get("message")).contains("ORD-20261221-1024");
        assertThat(ledger.totalCount()).isEqualTo(1);
        assertThat(ledger.countForOrder("ORD-20261221-1024")).isEqualTo(1);
    }

    /** Verifies invalid refund inputs are rejected before touching the ledger. */
    @Test
    void refundOrderRejectsInvalidArgumentsWithoutRecording() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        assertThatThrownBy(() -> tools.refundOrder(" ", new BigDecimal("1.00"), "reason"))
                .hasMessageContaining("orderId");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", BigDecimal.ZERO, "reason"))
                .hasMessageContaining("amount");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("1.00"), " "))
                .hasMessageContaining("reason");
        assertThat(ledger.totalCount()).isZero();
    }

    /**
     * Verifies CNY monetary precision: sub-cent and over-precision amounts are rejected before any
     * ledger write, while valid values normalize to exact 2-decimal plain strings.
     */
    @Test
    void refundOrderEnforcesCnyTwoDecimalPrecision() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("12.345"), "reason"))
                .hasMessageContaining("2 decimal places");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("0.001"), "reason"))
                .hasMessageContaining("2 decimal places");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("1000001.00"), "reason"))
                .hasMessageContaining("must not exceed");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("-5.00"), "reason"))
                .hasMessageContaining("positive");
        assertThat(ledger.totalCount()).isZero();

        Map<String, Object> whole = tools.refundOrder("ORD-2", new BigDecimal("128"), "reason");
        assertThat(whole.get("amount")).isEqualTo("128.00");
        assertThat(ledger.records().get(0).amount().scale()).isEqualTo(2);

        Map<String, Object> oneDecimal = tools.refundOrder("ORD-3", new BigDecimal("128.5"), "reason");
        assertThat(oneDecimal.get("amount")).isEqualTo("128.50");
        assertThat(ledger.records().get(1).amount().scale()).isEqualTo(2);

        Map<String, Object> twoDecimal = tools.refundOrder("ORD-4", new BigDecimal("128.50"), "reason");
        assertThat(twoDecimal.get("amount")).isEqualTo("128.50");
        assertThat(ledger.totalCount()).isEqualTo(3);
    }

    /** Verifies stable persisted refund identifiers across replay and concurrent calls. */
    @Test
    void refundIdIsStableAcrossReplayAndConcurrentCalls() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        SessionKey sessionKey = SessionKey.of("session-1");

        DemoRefundLedger.RefundRecord first = ledger.record(
                sessionKey, "exec-1", "call-1", "ORD-STABLE", new BigDecimal("10.00"), "first");
        DemoRefundLedger.RefundRecord second = ledger.record(
                sessionKey, "exec-2", "call-2", "ORD-STABLE", new BigDecimal("20.00"), "second");

        assertThat(first.refundId()).isNotBlank().startsWith("RF-");
        assertThat(second.refundId()).isNotBlank().startsWith("RF-");
        assertThat(first.refundId()).isNotEqualTo(second.refundId());

        DemoRefundLedger.RefundRecord replayed = ledger.record(
                sessionKey, "exec-1", "call-1", "ORD-STABLE", new BigDecimal("10.00"), "first");
        assertThat(replayed).isSameAs(first);
        assertThat(ledger.totalCount()).isEqualTo(2);

        DemoRefundLedger concurrentLedger = new DemoRefundLedger();
        SessionKey concurrentKey = SessionKey.of("session-c");
        int threads = 8;
        ExecutorService executor = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        List<DemoRefundLedger.RefundRecord> results = new CopyOnWriteArrayList<>();
        try {
            for (int index = 0; index < threads; index++) {
                int callIndex = index;
                executor.submit(() -> {
                    try {
                        start.await(5, TimeUnit.SECONDS);
                        results.add(concurrentLedger.record(
                                concurrentKey, "exec-" + callIndex, "call-" + callIndex,
                                "ORD-CONCURRENT", new BigDecimal("5.00"),
                                "concurrent-" + callIndex));
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                    } finally {
                        done.countDown();
                    }
                });
            }
            start.countDown();
            assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            executor.shutdownNow();
        }

        Set<String> distinctIds = results.stream()
                .map(DemoRefundLedger.RefundRecord::refundId)
                .collect(Collectors.toSet());
        assertThat(distinctIds).hasSize(threads);
    }

    /** Verifies query_order and check_inventory return deterministic fields and reject blanks. */
    @Test
    void queryOrderAndCheckInventoryReturnDeterministicStatuses() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        Map<String, Object> order = tools.queryOrder("ORD-20261221-1024");
        assertThat(order.get("orderId")).isEqualTo("ORD-20261221-1024");
        assertThat(order.get("amount")).isEqualTo("128.00");
        assertThat(order.get("currency")).isEqualTo("CNY");
        assertThat(order.get("refundable")).isEqualTo(true);
        assertThat(order.get("existingRefundCount")).isEqualTo(0);
        assertThatThrownBy(() -> tools.queryOrder(" ")).hasMessageContaining("orderId");

        Map<String, Object> first = tools.checkInventory("ORD-1024");
        Map<String, Object> second = tools.checkInventory("ORD-1024");
        assertThat(first).isEqualTo(second);
        assertThat(first.get("status")).isEqualTo("IN_STOCK");
        assertThat(first.get("available")).isEqualTo(40);
        assertThat(first.get("fulfillmentStatus")).isEqualTo("READY_TO_SHIP");
        assertThatThrownBy(() -> tools.checkInventory(" ")).hasMessageContaining("orderId");
    }

    /**
     * Verifies multi-user and multi-tenant isolation for {@code query_order} and {@code refund_order}
     * counts across identical order identifiers and shared {@code sessionId} values.
     */
    @Test
    void multiUserOrderQueryAndRefundCountsAreStrictlyScoped() {
        DriverManagerDataSource dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:refund_scope_" + UUID.randomUUID()
                        + ";DB_CLOSE_DELAY=-1;MODE=PostgreSQL",
                "sa",
                "");
        DemoRefundLedger ledger = new DemoRefundLedger(dataSource);
        DemoBackendTools tools = new DemoBackendTools(null, ledger);
        SessionKey userA = new SessionKey("tenant-a", "user-a", "shared-session");
        SessionKey userB = new SessionKey("tenant-a", "user-b", "shared-session");
        SessionKey otherTenant = new SessionKey("tenant-b", "user-a", "shared-session");
        ToolCallContext ctxA = new ToolCallContext(userA, RunKey.of(userA, "run-a"), "c-a", "e-a", 0, null, null);
        ToolCallContext ctxB = new ToolCallContext(userB, RunKey.of(userB, "run-b"), "c-b", "e-b", 0, null, null);
        ToolCallContext ctxOther = new ToolCallContext(
                otherTenant, RunKey.of(otherTenant, "run-o"), "c-o", "e-o", 0, null, null);

        Map<String, Object> refundA = tools.refundOrder("ORD-1024", new BigDecimal("128.00"), "damaged", ctxA);
        assertThat(refundA.get("ledgerCountForOrder")).isEqualTo(1);
        assertThat(refundA.get("sessionLedgerCount")).isEqualTo(1);
        assertThat(refundA).doesNotContainKey("totalLedgerCount");

        assertThat(tools.queryOrder("ORD-1024", ctxA).get("existingRefundCount")).isEqualTo(1);
        assertThat(tools.queryOrder("ORD-1024", ctxB).get("existingRefundCount")).isEqualTo(0);
        assertThat(tools.queryOrder("ORD-1024", ctxOther).get("existingRefundCount")).isEqualTo(0);
        assertThat(tools.queryOrder("ORD-1024").get("existingRefundCount")).isEqualTo(0);

        Map<String, Object> refundB = tools.refundOrder("ORD-1024", new BigDecimal("128.00"), "duplicate", ctxB);
        assertThat(refundB.get("ledgerCountForOrder")).isEqualTo(1);
        assertThat(refundB.get("sessionLedgerCount")).isEqualTo(1);
        assertThat(refundB).doesNotContainKey("totalLedgerCount");
        assertThat(ledger.countForSession(userA)).isEqualTo(1);
        assertThat(ledger.countForSession(userB)).isEqualTo(1);
        assertThat(ledger.countForSession(otherTenant)).isZero();
        assertThat(ledger.totalCount()).isEqualTo(2);
    }

    /**
     * Verifies pre-start session-keyed drill arming closes the start race, promotes atomically to
     * {@link RunKey}, remains tenant-isolated, and clears cleanly on cancellation or deletion.
     */
    @Test
    void pendingSessionDrillPromotesAndConsumesOnceWithTenantIsolation() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);
        SessionKey tenantA = new SessionKey("tenant-a", "user-1", "shared-session");
        SessionKey tenantB = new SessionKey("tenant-b", "user-1", "shared-session");
        RunKey runA = RunKey.of(tenantA, "run-a");
        RunKey runB = RunKey.of(tenantB, "run-b");

        tools.armOutcomeUnknownDrillForSession(tenantA);
        assertThat(tools.promoteSessionDrillToRun(tenantB, runB)).isFalse();
        assertThat(tools.promoteSessionDrillToRun(tenantA, runA)).isTrue();
        assertThat(tools.isOutcomeUnknownDrillArmed(runA)).isTrue();
        assertThat(tools.isOutcomeUnknownDrillArmed(runB)).isFalse();

        // Clearing tenantA by full SessionKey must not wipe tenantB sharing the same sessionId.
        tools.armOutcomeUnknownDrillForSession(tenantB);
        tools.armOutcomeUnknownDrill(runB);
        tools.clearSessionDrills(tenantA);
        assertThat(tools.isOutcomeUnknownDrillArmed(runA)).isFalse();
        assertThat(tools.isOutcomeUnknownDrillArmed(runB)).isTrue();
        assertThat(tools.promoteSessionDrillToRun(tenantB, RunKey.of(tenantB, "run-b2"))).isTrue();
        tools.clearSessionDrills(tenantB);

        tools.armOutcomeUnknownDrillForSession(tenantA);
        ToolCallContext contextA = new ToolCallContext(tenantA, runA, "call-1", "exec-1", 0, null, null);
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("10.00"), "damaged", contextA))
                .isInstanceOf(ToolOutcomeUnknownException.class);
        assertThat(ledger.totalCount()).isEqualTo(1);
        assertThat(tools.promoteSessionDrillToRun(tenantA, runA)).isFalse();

        Map<String, Object> replayed = tools.refundOrder("ORD-1", new BigDecimal("10.00"), "damaged", contextA);
        assertThat(replayed.get("status")).isEqualTo("REFUNDED");
        assertThat(ledger.totalCount()).isEqualTo(1);
    }

    /** Verifies optional refundMethod passes through verbatim and post-commit read errors never fail a refund. */
    @Test
    void refundOrderPreservesRefundMethodAndIsolatesSecondaryCountFailures() {
        DemoRefundLedger failingCountsLedger = new DemoRefundLedger() {
            @Override
            public synchronized int countForOrder(SessionKey sessionKey, String orderId) {
                throw new IllegalStateException("secondary read outage");
            }

            @Override
            public synchronized int countForSession(SessionKey sessionKey) {
                throw new IllegalStateException("secondary read outage");
            }
        };
        DemoBackendTools tools = new DemoBackendTools(null, failingCountsLedger);
        SessionKey key = SessionKey.of("session-stat-fault");
        ToolCallContext ctx = new ToolCallContext(key, RunKey.of(key, "run-1"), "call-1", "exec-1", 0, null, null);

        Map<String, Object> result = tools.refundOrder(
                "ORD-20261221-1024",
                new BigDecimal("128.00"),
                "外包装严重变形",
                "store_credit",
                ctx);

        assertThat(result.get("status")).isEqualTo("REFUNDED");
        assertThat(result.get("reason")).isEqualTo("外包装严重变形");
        assertThat(result.get("refundMethod")).isEqualTo("STORE_CREDIT");
        assertThat(result.get("ledgerCountForOrder")).isEqualTo(-1);
        assertThat(result.get("sessionLedgerCount")).isEqualTo(-1);
        assertThat(failingCountsLedger.totalCount()).isEqualTo(1);
        assertThat(failingCountsLedger.records().getFirst().reason()).isEqualTo("外包装严重变形");
        assertThat(failingCountsLedger.records().getFirst().refundMethod()).isEqualTo("STORE_CREDIT");

        assertThatThrownBy(() -> tools.refundOrder(
                "ORD-20261221-1024", new BigDecimal("10.00"), "bad method", "CRYPTO", ctx))
                .hasMessageContaining("refundMethod");
        assertThat(failingCountsLedger.totalCount()).isEqualTo(1);
    }

    /** Verifies the calculate tool evaluates safe expressions via the recursive-descent parser. */
    @Test
    void calculateToolEvaluatesArithmeticSafely() {
        DemoBackendTools tools = new DemoBackendTools(null, new DemoRefundLedger());
        Map<String, Object> result = tools.calculator("(10 + 5) * 2 / 3");
        assertThat(result.get("formatted")).isEqualTo("10");
    }

    /** Finds one scanned tool by name or fails with a clear assertion message. */
    private static AgentTool requireTool(List<AgentTool> tools, String name) {
        return tools.stream()
                .filter(tool -> tool.definition().name().equals(name))
                .findFirst()
                .orElseThrow(() -> new AssertionError("Missing tool: " + name));
    }
}
