/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.domain.session.StoredRun;
import io.github.kongweiguang.ja.agent.domain.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.domain.suspension.SuspensionKind;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.agent.infrastructure.tool.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.ai.domain.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Real-runtime Ja 1.0 acceptance matrix for unified approval suspensions and the tenant-scoped
 * idempotent refund ledger.
 *
 * @author kongweiguang
 */
class DemoRefundApprovalMatrixTest {
    private static final DemoOperatorContext OPERATOR = DemoOperatorContext.defaultOperator();
    private static final String SINGLE_PROMPT = "演示一笔退款审批";
    private static final String BATCH_PROMPT = "批量处理两笔退款";

    /** Proves zero ledger rows before approval, one after approval, and idempotency on replay. */
    @Test
    void approveRecordsExactlyOneLedgerEntryIncludingDuplicates() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        try (DemoRuntimeManagerTest.Harness harness = harness(new InMemorySessionStore(), ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, OPERATOR).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, SINGLE_PROMPT, List.of(), "general-assistant", null, "approve-once",
                    "start", null, null, null, false, OPERATOR).run();

            SuspensionBatch batch = DemoRuntimeManagerTest.awaitApprovalBatch(
                    manager, sessionId, run.runId(), OPERATOR);
            assertThat(ledger.totalCount()).isZero();
            var item = batch.items().getFirst();
            assertThat(item.kind()).isEqualTo(SuspensionKind.APPROVAL);

            var outcome = manager.submitSuspensionItem(
                    sessionId, run.runId(), item.itemId(), batch.batchId(), batch.revision(),
                    "op-approve-1", "APPROVE", "approved", null, OPERATOR);
            assertThat(outcome.becameReady()).isTrue();

            DemoRuntimeManagerTest.awaitTerminal(manager, sessionId, run.runId(), OPERATOR);
            assertThat(ledger.totalCount()).isEqualTo(1);

            DemoRefundLedger.RefundRecord recorded = ledger.records().getFirst();
            DemoRefundLedger.RefundRecord repeated = ledger.record(
                    OPERATOR.sessionKey(recorded.sessionId()),
                    recorded.executionKey(),
                    recorded.toolCallId(),
                    recorded.orderId(),
                    recorded.amount(),
                    recorded.reason());
            assertThat(repeated).isSameAs(recorded);
            assertThat(ledger.totalCount()).isEqualTo(1);
        }
    }

    /** Proves a human denial closes the run without executing the real refund tool. */
    @Test
    void denyRecordsNoLedgerEntry() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        try (DemoRuntimeManagerTest.Harness harness = harness(new InMemorySessionStore(), ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, OPERATOR).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, SINGLE_PROMPT, List.of(), "general-assistant", null, "deny-once",
                    "start", null, null, null, false, OPERATOR).run();

            SuspensionBatch batch = DemoRuntimeManagerTest.awaitApprovalBatch(
                    manager, sessionId, run.runId(), OPERATOR);
            var item = batch.items().getFirst();
            manager.submitSuspensionItem(
                    sessionId, run.runId(), item.itemId(), batch.batchId(), batch.revision(),
                    "op-deny-1", "DENY", "denied", null, OPERATOR);
            DemoRuntimeManagerTest.awaitTerminal(manager, sessionId, run.runId(), OPERATOR);
            assertThat(ledger.totalCount()).isZero();
        }
    }

    /** Proves mixed batch decisions execute only the approved refund and reject stale revisions. */
    @Test
    void mixedBatchRecordsOnlyApprovedRefund() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        try (DemoRuntimeManagerTest.Harness harness = harness(new InMemorySessionStore(), ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, OPERATOR).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, BATCH_PROMPT, List.of(), "general-assistant", null, "mixed-batch",
                    "start", null, null, null, false, OPERATOR).run();

            SuspensionBatch batch = DemoRuntimeManagerTest.awaitApprovalBatch(
                    manager, sessionId, run.runId(), OPERATOR);
            assertThat(batch.items()).hasSize(2);
            assertThat(ledger.totalCount()).isZero();

            var firstResult = manager.submitSuspensionItem(
                    sessionId, run.runId(), batch.items().get(0).itemId(),
                    batch.batchId(), batch.revision(),
                    "mixed-1", "APPROVE", "approve first", null, OPERATOR);
            assertThat(firstResult.becameReady()).isFalse();
            assertThat(ledger.totalCount()).isZero();

            // Using old revision must be rejected with SUSPENSION_CONFLICT.
            assertThatThrownBy(() -> manager.submitSuspensionItem(
                    sessionId, run.runId(), batch.items().get(1).itemId(),
                    batch.batchId(), batch.revision(),
                    "mixed-stale", "DENY", "stale", null, OPERATOR))
                    .isInstanceOf(JaException.class)
                    .extracting(error -> ((JaException) error).errorCode())
                    .isEqualTo(JaErrorCode.SUSPENSION_CONFLICT);

            var secondResult = manager.submitSuspensionItem(
                    sessionId, run.runId(), batch.items().get(1).itemId(),
                    batch.batchId(), firstResult.batch().revision(),
                    "mixed-2", "DENY", "deny second", null, OPERATOR);
            assertThat(secondResult.becameReady()).isTrue();

            DemoRuntimeManagerTest.awaitTerminal(manager, sessionId, run.runId(), OPERATOR);
            assertThat(ledger.totalCount()).isEqualTo(1);
            assertThat(ledger.records().getFirst().orderId()).isEqualTo("ORD-1024");
        }
    }

    /** Proves a durable open suspension survives a full runtime coordinator restart. */
    @Test
    void waitingBatchRecoversAfterRestartWithoutDuplicateRefund() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        InMemorySessionStore store = new InMemorySessionStore();
        String sessionId;
        String runId;
        SuspensionBatch batch;
        try (DemoRuntimeManagerTest.Harness first = harness(store, ledger)) {
            sessionId = first.manager().createSession(null, OPERATOR).sessionId();
            runId = first.manager().startOrEnqueueRun(
                    sessionId, SINGLE_PROMPT, List.of(), "general-assistant", null, "restart-waiting",
                    "start", null, null, null, false, OPERATOR).run().runId();
            batch = DemoRuntimeManagerTest.awaitApprovalBatch(
                    first.manager(), sessionId, runId, OPERATOR);
            assertThat(ledger.totalCount()).isZero();
        }

        try (DemoRuntimeManagerTest.Harness restarted = harness(store, ledger)) {
            DemoRuntimeManager manager = restarted.manager();
            SuspensionBatch reopened = manager.openSuspension(sessionId, runId, OPERATOR).orElseThrow();
            assertThat(reopened.batchId()).isEqualTo(batch.batchId());
            manager.submitSuspensionItem(
                    sessionId, runId, reopened.items().getFirst().itemId(),
                    reopened.batchId(), reopened.revision(),
                    "restart-approve-1", "APPROVE", "after restart", null, OPERATOR);
            DemoRuntimeManagerTest.awaitTerminal(manager, sessionId, runId, OPERATOR);
            assertThat(ledger.totalCount()).isEqualTo(1);
        }
    }

    private static DemoRuntimeManagerTest.Harness harness(
            InMemorySessionStore store, DemoRefundLedger ledger) {
        DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(backendTools);
        return DemoRuntimeManagerTest.Harness.create(
                store, new DemoSimulatedProvider(), tools, backendTools, ledger);
    }
}
