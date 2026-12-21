/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure.tools;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.infrastructure.tool.ReflectiveToolRegistrar;
import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/**
 * Verification tests for the real refund ledger and demo backend tools.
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

    /** Verifies concurrent retries of one runtime tool call still produce one ledger entry. */
    @Test
    void ledgerDeduplicatesConcurrentRetriesBySessionAndToolCall() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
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
                                "session-1", "call-1", "ORD-1",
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
        assertThat(ledger.findByToolCall("session-1", "call-1")).containsSame(first);
        assertThatThrownBy(() -> ledger.record(
                "session-1", "call-1", "ORD-1", new BigDecimal("99.00"), "damaged"))
                .hasMessageContaining("different refund data");
        assertThat(ledger.totalCount()).isEqualTo(1);
    }

    /** Verifies JDBC durability keeps exactly-once refund identity across a ledger restart. */
    @Test
    void ledgerPersistsIdempotentRefundAcrossRestart() {
        DriverManagerDataSource dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:refund_ledger_" + UUID.randomUUID()
                        + ";DB_CLOSE_DELAY=-1;MODE=PostgreSQL",
                "sa",
                "");
        DemoRefundLedger first = new DemoRefundLedger(dataSource);
        DemoRefundLedger.RefundRecord original = first.record(
                "session-1", "call-1", "ORD-9", new BigDecimal("12.50"), "damaged");
        assertThat(first.totalCount()).isEqualTo(1);

        DemoRefundLedger restarted = new DemoRefundLedger(dataSource);
        assertThat(restarted.totalCount()).isEqualTo(1);
        DemoRefundLedger.RefundRecord repeated = restarted.record(
                "session-1", "call-1", "ORD-9", new BigDecimal("12.50"), "damaged");

        assertThat(repeated).isEqualTo(original);
        assertThat(restarted.findByToolCall("session-1", "call-1")).contains(repeated);
        assertThat(restarted.records()).containsExactly(original);
        assertThat(restarted.countForOrder("ORD-9")).isEqualTo(1);
        assertThat(restarted.totalCount()).isEqualTo(1);
        assertThatThrownBy(() -> restarted.record(
                "session-1", "call-1", "ORD-9", new BigDecimal("99.00"), "damaged"))
                .hasMessageContaining("different refund data");
        restarted.record("ORD-10", new BigDecimal("1.00"), "legacy-1");
        restarted.record("ORD-10", new BigDecimal("1.00"), "legacy-2");
        assertThat(restarted.totalCount()).isEqualTo(3);
        assertThat(restarted.countForOrder("ORD-10")).isEqualTo(2);
    }

    /** Verifies the scanned annotations preserve existing tools and gate refund_order on approval. */
    @Test
    void refundOrderRequiresApprovalAndKeepsExistingTools() {
        DemoBackendTools tools = new DemoBackendTools(null, new DemoRefundLedger());
        List<AgentTool> scanned = new ReflectiveToolRegistrar().scan(tools);

        List<String> names = scanned.stream()
                .map(tool -> tool.definition().name())
                .toList();
        assertThat(names)
                .containsExactlyInAnyOrder(
                        "system_time",
                        "calculator",
                        "server_metrics",
                        "knowledge_search",
                        "batch_diagnostic_job",
                        "refund_order",
                        "check_inventory");

        AgentTool refund = requireTool(scanned, "refund_order");
        assertThat(refund.flags().requiresApproval()).isTrue();
        assertThat(refund.flags().readOnly()).isFalse();
        assertThat(refund.flags().concurrencySafe()).isFalse();

        AgentTool inventory = requireTool(scanned, "check_inventory");
        assertThat(inventory.flags().requiresApproval()).isFalse();
        assertThat(inventory.flags().readOnly()).isTrue();
        assertThat(inventory.flags().concurrencySafe()).isTrue();
    }

    /** Verifies refund_order records exactly one ledger entry and returns confirmation details. */
    @Test
    void refundOrderRecordsLedgerEntryAndConfirmation() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        Map<String, Object> result = tools.refundOrder(
                "ORD-20261221-1024", new BigDecimal("128.00"), "Duplicate charge");

        assertThat(result.get("status")).isEqualTo("REFUNDED");
        assertThat(result.get("orderId")).isEqualTo("ORD-20261221-1024");
        assertThat(result.get("amount")).isEqualTo(new BigDecimal("128.00"));
        assertThat(result.get("reason")).isEqualTo("Duplicate charge");
        assertThat(result.get("ledgerCountForOrder")).isEqualTo(1);
        assertThat(result.get("totalLedgerCount")).isEqualTo(1);
        assertThat((String) result.get("message")).contains("ORD-20261221-1024");
        assertThat(ledger.totalCount()).isEqualTo(1);
        assertThat(ledger.countForOrder("ORD-20261221-1024")).isEqualTo(1);
        assertThat(ledger.records().getFirst().amount()).isEqualByComparingTo("128.00");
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
     * Verifies CNY monetary precision: sub-cent and over-precision amounts are rejected before
     * any ledger write, while whole and one-decimal amounts normalize to exact 2-decimal values.
     */
    @Test
    void refundOrderEnforcesCnyTwoDecimalPrecision() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        // Sub-cent and over-precision amounts are rejected with zero ledger writes.
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("12.345"), "reason"))
                .hasMessageContaining("2 decimal places");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("0.001"), "reason"))
                .hasMessageContaining("2 decimal places");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("1000001.00"), "reason"))
                .hasMessageContaining("must not exceed");
        assertThatThrownBy(() -> tools.refundOrder("ORD-1", new BigDecimal("-5.00"), "reason"))
                .hasMessageContaining("positive");
        assertThat(ledger.totalCount()).isZero();

        // Valid amounts normalize to exact 2-decimal values.
        Map<String, Object> whole = tools.refundOrder("ORD-2", new BigDecimal("128"), "reason");
        assertThat(whole.get("amount")).isEqualTo(new BigDecimal("128.00"));
        assertThat(ledger.records().get(0).amount()).isEqualTo(new BigDecimal("128.00"));
        assertThat(ledger.records().get(0).amount().scale()).isEqualTo(2);

        Map<String, Object> oneDecimal = tools.refundOrder("ORD-3", new BigDecimal("128.5"), "reason");
        assertThat(oneDecimal.get("amount")).isEqualTo(new BigDecimal("128.50"));
        assertThat(ledger.records().get(1).amount()).isEqualTo(new BigDecimal("128.50"));
        assertThat(ledger.records().get(1).amount().scale()).isEqualTo(2);

        Map<String, Object> twoDecimal = tools.refundOrder("ORD-4", new BigDecimal("128.50"), "reason");
        assertThat(twoDecimal.get("amount")).isEqualTo(new BigDecimal("128.50"));
        assertThat(ledger.records().get(2).amount()).isEqualTo(new BigDecimal("128.50"));
        assertThat(ledger.totalCount()).isEqualTo(3);
    }

    /**
     * Verifies stable persisted refund identifiers: replaying an earlier refund after another
     * refund occurred returns the original refundId, and concurrent distinct refunds on the same
     * order receive distinct refundIds.
     */
    @Test
    void refundIdIsStableAcrossReplayAndConcurrentCalls() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        // Record refund 1 then refund 2 on the same order via distinct tool-call identities.
        DemoRefundLedger.RefundRecord first = ledger.record(
                "session-1", "call-1", "ORD-STABLE", new BigDecimal("10.00"), "first");
        DemoRefundLedger.RefundRecord second = ledger.record(
                "session-1", "call-2", "ORD-STABLE", new BigDecimal("20.00"), "second");

        assertThat(first.refundId()).isNotBlank();
        assertThat(second.refundId()).isNotBlank();
        assertThat(first.refundId()).isNotEqualTo(second.refundId());

        // Replaying refund 1 returns its original persisted refundId, not a count-derived one.
        DemoRefundLedger.RefundRecord replayed = ledger.record(
                "session-1", "call-1", "ORD-STABLE", new BigDecimal("10.00"), "first");
        assertThat(replayed.refundId()).isEqualTo(first.refundId());
        assertThat(replayed).isSameAs(first);
        assertThat(ledger.totalCount()).isEqualTo(2);

        // Concurrent distinct refunds on the same order get distinct refundIds.
        DemoRefundLedger concurrentLedger = new DemoRefundLedger();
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
                                "session-c", "call-" + callIndex, "ORD-CONCURRENT",
                                new BigDecimal("5.00"), "concurrent-" + callIndex));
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

        assertThat(concurrentLedger.totalCount()).isEqualTo(threads);
        assertThat(results).hasSize(threads);
        java.util.Set<String> distinctIds = results.stream()
                .map(DemoRefundLedger.RefundRecord::refundId)
                .collect(java.util.stream.Collectors.toSet());
        assertThat(distinctIds).hasSize(threads);
    }

    /** Verifies the tool always returns the persisted refundId from the ledger record. */
    @Test
    void refundOrderReturnsPersistedRefundId() {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools tools = new DemoBackendTools(null, ledger);

        Map<String, Object> result = tools.refundOrder(
                "ORD-20261221-1024", new BigDecimal("128.00"), "Duplicate charge");

        String refundId = (String) result.get("refundId");
        assertThat(refundId).isNotBlank();
        assertThat(refundId).startsWith("RF-");
        assertThat(ledger.records().getFirst().refundId()).isEqualTo(refundId);
        // ledgerCountForOrder is informational metadata only, not the refundId source.
        assertThat(result.get("ledgerCountForOrder")).isEqualTo(1);
        assertThat(refundId).isNotEqualTo("RF-ORD-20261221-1024-1");
    }

    /** Verifies inventory results are deterministic functions of the order identifier. */
    @Test
    void checkInventoryReturnsDeterministicStatus() {
        DemoBackendTools tools = new DemoBackendTools(null, new DemoRefundLedger());

        Map<String, Object> first = tools.checkInventory("ORD-1024");
        Map<String, Object> second = tools.checkInventory("ORD-1024");
        assertThat(first).isEqualTo(second);
        assertThat(first.get("orderId")).isEqualTo("ORD-1024");
        assertThat(first.get("status")).isEqualTo("IN_STOCK");
        assertThat(first.get("available")).isEqualTo(40);
        assertThat(first.get("fulfillmentStatus")).isEqualTo("READY_TO_SHIP");

        Map<String, Object> unknown = tools.checkInventory("ORD-UNKNOWN-7");
        assertThat(unknown).isEqualTo(tools.checkInventory("ORD-UNKNOWN-7"));
        assertThat(unknown).containsKeys("sku", "warehouse", "status", "available", "backorder");
        assertThatThrownBy(() -> tools.checkInventory(" "))
                .hasMessageContaining("orderId");
    }

    /** Finds one scanned tool by name or fails the assertion with a helpful message. */
    private static AgentTool requireTool(List<AgentTool> tools, String name) {
        return tools.stream()
                .filter(tool -> tool.definition().name().equals(name))
                .findFirst()
                .orElseThrow(() -> new AssertionError("Missing tool: " + name));
    }
}
