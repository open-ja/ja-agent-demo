/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalDecision;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalSubmission;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.domain.session.StoredApprovalBatch;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.agent.infrastructure.tool.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.ai.domain.json.JsonNumber;
import io.github.kongweiguang.ja.ai.domain.json.JsonString;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

/**
 * Real-runtime acceptance matrix for approval gating and the actual idempotent refund ledger.
 *
 * @author kongweiguang
 */
class DemoRefundApprovalMatrixTest {
    private static final String SINGLE_PROMPT = "演示一笔退款审批";
    private static final String BATCH_PROMPT = "批量处理两笔退款";

    /** Proves zero before approval, one after approval, and one after duplicate submission/retry. */
    @Test
    void approveRecordsExactlyOneLedgerEntryIncludingDuplicates() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        try (DemoRuntimeManagerTest.Harness harness = harness(new InMemorySessionStore(), ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, SINGLE_PROMPT, "approve-once");
            ApprovalBatchView batch = awaitApproval(manager, sessionId);
            assertThat(ledger.totalCount()).isZero();
            var summary = batch.approvals().getFirst().request().argumentSummary();
            assertThat(summary.get("orderId")).isInstanceOfSatisfying(JsonString.class,
                    value -> assertThat(value.value()).isEqualTo("ORD-20261221-1024"));
            assertThat(summary.get("amount")).isInstanceOf(JsonNumber.class);
            assertThat(summary.get("reason")).isInstanceOfSatisfying(JsonString.class,
                    value -> assertThat(value.value()).isEqualTo("Duplicate charge"));

            DemoRuntimeManager.ApprovalSubmissionOutcome outcome = manager.submitApprovalDecision(
                    sessionId,
                    batch.approvals().getFirst().request().approvalId(),
                    batch.expectedSessionVersion(),
                    ApprovalDecision.APPROVE,
                    "approved",
                    "operator");
            assertThat(outcome.remaining()).isZero();
            awaitTerminal(manager, run.runId());
            assertThat(ledger.totalCount()).isEqualTo(1);

            manager.submitApprovalDecision(
                    sessionId,
                    batch.approvals().getFirst().request().approvalId(),
                    batch.expectedSessionVersion(),
                    ApprovalDecision.APPROVE,
                    "approved",
                    "operator");
            DemoRefundLedger.RefundRecord recorded = ledger.records().getFirst();
            DemoRefundLedger.RefundRecord repeated = ledger.record(
                    recorded.sessionId(),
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
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, SINGLE_PROMPT, "deny-once");
            ApprovalBatchView batch = awaitApproval(manager, sessionId);

            manager.submitApprovalDecision(
                    sessionId,
                    batch.approvals().getFirst().request().approvalId(),
                    batch.expectedSessionVersion(),
                    ApprovalDecision.DENY,
                    "denied",
                    "operator");
            awaitTerminal(manager, run.runId());

            assertThat(ledger.totalCount()).isZero();
        }
    }

    /** Proves server-clock expiry is persisted and resumed without executing the refund. */
    @Test
    void expiryRecordsNoLedgerEntry() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        InMemorySessionStore store = new InMemorySessionStore();
        try (DemoRuntimeManagerTest.Harness harness = harness(store, ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, "审批过期", "expire-once");
            ApprovalBatchView batch = awaitApproval(manager, sessionId);
            SessionKey key = SessionKey.of(sessionId);
            Instant expiresAt = batch.approvals().getFirst().request().expiresAt();

            store.recordDecision(
                    key,
                    new ApprovalSubmission(
                            batch.approvals().getFirst().request().approvalId(),
                            batch.expectedSessionVersion(),
                            ApprovalDecision.EXPIRED,
                            "server clock"),
                    "server-clock",
                    expiresAt);
            manager.resumeRun(sessionId, run.runId());
            awaitTerminal(manager, run.runId());

            assertThat(ledger.totalCount()).isZero();
        }
    }

    /** Proves mixed batch decisions preserve remaining counts and execute only the approved call. */
    @Test
    void mixedBatchRecordsOnlyApprovedRefundAndAccurateRemainingCount() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        try (DemoRuntimeManagerTest.Harness harness = harness(new InMemorySessionStore(), ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, BATCH_PROMPT, "mixed-batch");
            ApprovalBatchView batch = awaitApproval(manager, sessionId);
            assertThat(batch.approvals()).hasSize(2);
            assertThat(ledger.totalCount()).isZero();

            DemoRuntimeManager.ApprovalSubmissionOutcome first = manager.submitApprovalDecision(
                    sessionId,
                    batch.approvals().get(0).request().approvalId(),
                    batch.expectedSessionVersion(),
                    ApprovalDecision.APPROVE,
                    "approve first",
                    "operator");
            assertThat(first.remaining()).isEqualTo(1);
            assertThat(ledger.totalCount()).isZero();

            DemoRuntimeManager.ApprovalSubmissionOutcome second = manager.submitApprovalDecision(
                    sessionId,
                    batch.approvals().get(1).request().approvalId(),
                    batch.expectedSessionVersion(),
                    ApprovalDecision.DENY,
                    "deny second",
                    "operator");
            assertThat(second.remaining()).isZero();
            awaitTerminal(manager, run.runId());

            assertThat(ledger.totalCount()).isEqualTo(1);
            assertThat(ledger.records().getFirst().orderId()).isEqualTo("ORD-1024");
        }
    }

    /** Proves a durable WAITING batch can be approved after a full manager restart. */
    @Test
    void waitingBatchRecoversAfterRestartWithoutDuplicateRefund() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        InMemorySessionStore store = new InMemorySessionStore();
        String sessionId;
        String runId;
        ApprovalBatchView batch;
        try (DemoRuntimeManagerTest.Harness first = harness(store, ledger)) {
            sessionId = first.manager().createSession(null).sessionId();
            runId = first.manager().startRun(sessionId, SINGLE_PROMPT, "restart-waiting").runId();
            batch = awaitApproval(first.manager(), sessionId);
            assertThat(ledger.totalCount()).isZero();
        }

        try (DemoRuntimeManagerTest.Harness restarted = harness(store, ledger)) {
            DemoRuntimeManager manager = restarted.manager();
            SessionKey key = SessionKey.of(sessionId);
            assertThat(manager.approvalBatch(key).orElseThrow().state())
                    .isEqualTo(ApprovalBatchStatus.WAITING);
            assertThat(manager.suspendedRunId(sessionId)).isEqualTo(runId);
            assertThat(ledger.totalCount()).isZero();

            manager.submitApprovalDecision(
                    sessionId,
                    batch.approvals().getFirst().request().approvalId(),
                    batch.expectedSessionVersion(),
                    ApprovalDecision.APPROVE,
                    "approved after restart",
                    "operator");
            awaitTerminal(manager, runId);
            assertThat(ledger.totalCount()).isEqualTo(1);
        }
    }

    /** Simulates a crash after the final decision commit but before claim, then recovers READY. */
    @Test
    void readyBatchRecoversAfterRestartWithoutPreclaimSideEffect() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        InMemorySessionStore store = new InMemorySessionStore();
        String sessionId;
        String runId;
        try (DemoRuntimeManagerTest.Harness first = harness(store, ledger)) {
            DemoRuntimeManager manager = first.manager();
            sessionId = manager.createSession(null).sessionId();
            runId = manager.startRun(sessionId, SINGLE_PROMPT, "restart-ready").runId();
            ApprovalBatchView batch = awaitApproval(manager, sessionId);
            SessionKey key = SessionKey.of(sessionId);

            // Test-only crash point: persist the decision directly, without calling resume/claim.
            store.recordDecision(
                    key,
                    new ApprovalSubmission(
                            batch.approvals().getFirst().request().approvalId(),
                            batch.expectedSessionVersion(),
                            ApprovalDecision.APPROVE,
                            "committed before crash"),
                    "operator",
                    Instant.now());
            Optional<StoredApprovalBatch> ready = store.findOpenBatch(key);
            assertThat(ready.orElseThrow().state())
                    .isEqualTo(ApprovalBatchStatus.READY);
            assertThat(ledger.totalCount()).isZero();
        }

        try (DemoRuntimeManagerTest.Harness restarted = harness(store, ledger)) {
            DemoRuntimeManager manager = restarted.manager();
            SessionKey key = SessionKey.of(sessionId);
            assertThat(manager.approvalBatch(key).orElseThrow().state())
                    .isEqualTo(ApprovalBatchStatus.READY);
            assertThat(ledger.totalCount()).isZero();

            manager.resumeRun(sessionId, runId);
            awaitTerminal(manager, runId);
            assertThat(ledger.totalCount()).isEqualTo(1);
        }
    }

    /** Builds a real manager around the real simulated provider, scanned tools, and supplied ledger. */
    private static DemoRuntimeManagerTest.Harness harness(
            InMemorySessionStore store, DemoRefundLedger ledger) {
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(
                new DemoBackendTools(null, ledger));
        return DemoRuntimeManagerTest.Harness.create(
                store, new DemoSimulatedProvider(), tools);
    }

    /** Waits until the real runtime has durably frozen its approval batch. */
    private static ApprovalBatchView awaitApproval(
            DemoRuntimeManager manager, String sessionId) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            Optional<ApprovalBatchView> batch = manager.pendingApprovals(sessionId);
            if (batch.isPresent()) {
                return batch.get();
            }
            Thread.sleep(10L);
        }
        throw new AssertionError("Approval batch did not become pending");
    }

    /** Waits for the actual run result rather than inferring completion from ledger state. */
    private static void awaitTerminal(DemoRuntimeManager manager, String runId) throws Exception {
        manager.requireRun(runId).result().toCompletableFuture().get(15, TimeUnit.SECONDS);
    }
}
