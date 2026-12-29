/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.AgentSession;
import io.github.kongweiguang.ja.agent.context.CompactionOutcome;
import io.github.kongweiguang.ja.agent.execution.ExecutionPhase;
import io.github.kongweiguang.ja.agent.governance.LoopGuardPolicy;
import io.github.kongweiguang.ja.agent.governance.MoneyAmount;
import io.github.kongweiguang.ja.agent.governance.RunAccounting;
import io.github.kongweiguang.ja.agent.governance.RunBudget;
import io.github.kongweiguang.ja.agent.execution.intent.ToolIntent;
import io.github.kongweiguang.ja.agent.execution.intent.ToolIntentState;
import io.github.kongweiguang.ja.agent.profile.RunProfile;
import io.github.kongweiguang.ja.agent.profile.RunProfileSnapshot;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.context.CompactionDetails;
import io.github.kongweiguang.ja.agent.context.CompactionPayload;
import io.github.kongweiguang.ja.agent.session.EntryType;
import io.github.kongweiguang.ja.agent.store.codec.MessageCodec;
import io.github.kongweiguang.ja.agent.session.SessionEntry;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.session.SessionReadView;
import io.github.kongweiguang.ja.agent.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.session.SessionTree;
import io.github.kongweiguang.ja.agent.store.CancellationIntent;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.subrun.SubRunPolicy;
import io.github.kongweiguang.ja.agent.suspension.ApprovalAnswer;
import io.github.kongweiguang.ja.agent.suspension.ApprovalRequest;
import io.github.kongweiguang.ja.agent.suspension.InputRequest;
import io.github.kongweiguang.ja.agent.suspension.ItemState;
import io.github.kongweiguang.ja.agent.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.suspension.SuspensionItem;
import io.github.kongweiguang.ja.agent.suspension.SuspensionState;
import io.github.kongweiguang.ja.agent.tool.ReplayPolicy;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionPolicy;
import io.github.kongweiguang.ja.agent.tool.ToolOrigin;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.model.ImageContent;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.PromptCachePolicy;
import io.github.kongweiguang.ja.ai.model.StopReason;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoObservabilityService;
import io.github.kongweiguang.ja.demo.application.DemoRunStateProjector;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OutputContractView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ProfileSummaryView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunSnapshotView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SuspensionBatchView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.UnknownOutcomeView;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Pure mapper tests for clean-slate Ja 1.0 {@code /api/v1} projections.
 *
 * @author kongweiguang
 */
class DemoViewMapperTest {
    /** Verifies canonical hyphenated output contract IDs and object schemas. */
    @Test
    void outputContractsExposeCanonicalIdsAndSchemas() {
        List<OutputContractView> contracts = DemoViewMapper.outputContracts(DemoOutputContracts.all());
        assertThat(contracts).hasSize(3);
        assertThat(contracts).extracting(OutputContractView::id)
                .containsExactly("order-analysis", "incident-report", "code-review");
        assertThat(contracts).allSatisfy(contract -> {
            assertThat(contract.name()).isNotBlank();
            assertThat(contract.description()).isNotBlank();
            assertThat(contract.strategy()).isEqualTo("AUTO");
            assertThat(contract.maxCorrectionAttempts()).isEqualTo(2);
            assertThat(contract.schema()).containsEntry("type", "object");
        });
    }

    /** Verifies {@link RunProfile} maps budget ceilings and tool allowlists accurately. */
    @Test
    void profileMapsBudgetAndTools() {
        RunProfile profile = RunProfile.builder("order-assistant", ModelRef.mock("demo-model"))
                .displayName("订单助手")
                .description("旗舰")
                .allowedTools(Set.of("query_order", "refund_order"))
                .defaultBudget(RunBudget.builder()
                        .maxModelCalls(24)
                        .maxToolCalls(32)
                        .maxTotalTokens(200_000L)
                        .maxActiveDuration(Duration.ofMinutes(5))
                        .maxCost(new MoneyAmount(new BigDecimal("5.00"), "USD"))
                        .build())
                .defaultOutputContractId(DemoOutputContracts.ORDER_ANALYSIS_ID)
                .thinkingLevel(ThinkingLevel.MEDIUM)
                .build();

        ProfileSummaryView view = DemoViewMapper.profile(profile);
        assertThat(view.id()).isEqualTo("order-assistant");
        assertThat(view.allowedTools()).containsExactly("query_order", "refund_order");
        assertThat(view.defaultOutputContractId()).isEqualTo("order-analysis");
        assertThat(view.budgetSummary()).isNotNull();
        assertThat(view.budgetSummary().maxCostAmount()).isEqualTo("5.00");
        assertThat(view.budgetSummary().maxCostCurrency()).isEqualTo("USD");
    }

    /** Verifies unified suspension mapping converts {@code USER_INPUT} to wire kind {@code INPUT}. */
    @Test
    void suspensionBatchMapsApprovalAndUserInputWireKinds() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        RunKey runKey = RunKey.of(SessionKey.of("session-1"), "run-1");
        SuspensionItem approval = new SuspensionItem(
                "item-1",
                0,
                "intent-1",
                new ApprovalRequest(
                        "call-1",
                        "refund_order",
                        JsonObject.builder().put("orderId", "ORD-1024").build(),
                        "需人工确认"),
                now.plusSeconds(3600),
                ItemState.ANSWERED,
                new ApprovalAnswer(true, "approved"),
                "demo-operator",
                "op-1",
                now);
        SuspensionItem input = new SuspensionItem(
                "item-2",
                1,
                "intent-2",
                new InputRequest(
                        "待补充信息",
                        "填写原因",
                        JsonObject.builder().put("type", "object").build()),
                now.plusSeconds(3600),
                ItemState.PENDING,
                null,
                null,
                null,
                null);
        SuspensionBatch batch = new SuspensionBatch(
                "batch-1", runKey, 2L, SuspensionState.OPEN, List.of(approval, input), now, null);

        SuspensionBatchView mapped = DemoViewMapper.suspensionBatch(batch);
        assertThat(mapped.batchId()).isEqualTo("batch-1");
        assertThat(mapped.runId()).isEqualTo("run-1");
        assertThat(mapped.revision()).isEqualTo(2L);
        assertThat(mapped.state()).isEqualTo("OPEN");
        assertThat(mapped.items()).hasSize(2);
        assertThat(mapped.items().get(0).kind()).isEqualTo("APPROVAL");
        assertThat(mapped.items().get(0).approval().toolName()).isEqualTo("refund_order");
        assertThat(mapped.items().get(0).answer()).containsEntry("approved", true);
        assertThat(mapped.items().get(1).kind()).isEqualTo("INPUT");
        assertThat(mapped.items().get(1).input().title()).isEqualTo("待补充信息");
    }

    /** Verifies unknown-outcome view joins a real {@link DemoRefundLedger.RefundRecord} voucher. */
    @Test
    void unknownOutcomeJoinsRealLedgerRecord() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        RunKey runKey = RunKey.of(SessionKey.of("session-1"), "run-1");
        ToolIntent intent = new ToolIntent(
                runKey,
                "batch-1",
                0,
                "call-1",
                "refund_order",
                JsonObject.builder().put("orderId", "ORD-1").build(),
                "hash-1",
                ReplayPolicy.NEVER,
                "exec-1",
                ToolIntentState.OUTCOME_UNKNOWN,
                1,
                1L,
                null,
                null,
                null,
                now,
                ToolOrigin.local(),
                null);
        DemoRefundLedger.RefundRecord voucher = new DemoRefundLedger.RefundRecord(
                "RF-ORD-1-abc",
                "default",
                "default",
                "session-1",
                "exec-1",
                "call-1",
                "ORD-1",
                new BigDecimal("128.00"),
                "破损",
                now);

        UnknownOutcomeView view = DemoViewMapper.unknownOutcome(
                new DemoRuntimeManager.UnknownOutcomeDetail(intent, 5L, voucher, "建议 CONFIRM_SUCCEEDED"));
        assertThat(view.intentId()).isEqualTo("batch-1:0");
        assertThat(view.executionKey()).isEqualTo("exec-1");
        assertThat(view.revision()).isEqualTo(5L);
        assertThat(view.ledgerRecord()).isNotNull();
        assertThat(view.ledgerRecord().refundId()).isEqualTo("RF-ORD-1-abc");
        assertThat(view.ledgerRecord().amount()).isEqualTo("128.00");
        assertThat(view.reconciliationHint()).contains("CONFIRM_SUCCEEDED");
    }

    /** Verifies {@link StoredRun} maps into {@link RunSnapshotView} and {@link StructuredOutputView}. */
    @Test
    void runSnapshotAndStructuredOutputProjectCleanly() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        StoredRun stored = sampleStoredRun(
                JsonObject.builder()
                        .put("orderId", "ORD-1")
                        .put("status", "REFUND_APPROVED")
                        .put("amount", "128.00")
                        .build(),
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                now);

        RunSnapshotView snapshot = DemoViewMapper.runSnapshot(
                stored, "1001", 42L, null, List.of(), List.of(), List.of(), null);
        assertThat(snapshot.runId()).isEqualTo("run-1");
        assertThat(snapshot.profileId()).isEqualTo("order-assistant");
        assertThat(snapshot.streamEpoch()).isEqualTo("1001");
        assertThat(snapshot.lastCursor()).isEqualTo(42L);
        assertThat(snapshot.output()).isNotNull();
        assertThat(snapshot.output().contractId()).isEqualTo("order-analysis");
        assertThat(snapshot.output().value()).containsEntry("orderId", "ORD-1");
        assertThat(snapshot.budget()).isNotNull();
    }

    /**
     * Verifies the persisted cancellation intent appears consistently in run, session, child, and
     * operation projections without rewriting the underlying live {@code RUNNING} state.
     */
    @Test
    void cancellationIntentProjectsAsCancelRequestedAcrossViews() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        CancellationIntent cancellation = new CancellationIntent(
                "cancel-op", "operator", "stop requested", now);
        StoredRun stored = sampleStoredRunWithCancellation(RunState.RUNNING, cancellation, now);
        assertThat(stored.state()).isEqualTo(RunState.RUNNING);
        assertThat(DemoRunStateProjector.effectiveRunState(stored)).isEqualTo("CANCEL_REQUESTED");

        RunSnapshotView runView = DemoViewMapper.runSnapshot(
                stored, "1001", 42L, null, List.of(), List.of(), List.of(), null);
        assertThat(runView.state()).isEqualTo("CANCEL_REQUESTED");
        assertThat(DemoViewMapper.childRun(stored).state()).isEqualTo("CANCEL_REQUESTED");

        SessionSnapshot snapshot = new SessionSnapshot(
                stored.sessionKey(), 1L, null, stored.runId(), "session", Map.of(), now, now, null);
        SessionReadView readView = new SessionReadView(snapshot, null, List.of(), 1L);
        assertThat(DemoViewMapper.summary(readView, stored, 0).runState()).isEqualTo("CANCEL_REQUESTED");

        AgentSession session = mock(AgentSession.class);
        when(session.readTree()).thenReturn(new SessionTree(snapshot, List.of()));
        var detail = DemoViewMapper.detailWithProjections(
                session, stored, null, List.of(stored), Map.of(), Map.of(), Map.of(),
                "1001", null, true, null, null);
        assertThat(detail.runState()).isEqualTo("CANCEL_REQUESTED");
        assertThat(detail.children()).singleElement()
                .extracting(DemoApiModels.ChildRunView::state)
                .isEqualTo("CANCEL_REQUESTED");

        DemoRuntimeManager manager = mock(DemoRuntimeManager.class);
        DemoOperatorPrincipalResolver principalResolver = mock(DemoOperatorPrincipalResolver.class);
        DemoStreamEpochResolver epochResolver = mock(DemoStreamEpochResolver.class);
        DemoOperatorContext operator = DemoOperatorContext.defaultOperator();
        MockHttpServletRequest request = new MockHttpServletRequest();
        when(principalResolver.resolve(request)).thenReturn(operator);
        when(manager.findOperation(operator.sessionKey(stored.sessionId()), "operation-1"))
                .thenReturn(java.util.Optional.of(stored));
        when(epochResolver.epochFor(stored.runId())).thenReturn("1001");
        DemoSessionController controller = new DemoSessionController(
                manager, principalResolver, epochResolver);
        assertThat(controller.operation(stored.sessionId(), "operation-1", request).state())
                .isEqualTo("CANCEL_REQUESTED");

        StoredRun terminalWithIntent = sampleStoredRunWithCancellation(RunState.COMPLETED, cancellation, now);
        assertThat(DemoRunStateProjector.effectiveRunState(terminalWithIntent)).isEqualTo("COMPLETED");
    }

    /** Verifies {@link CompactionOutcome} applied, skipped, failed, and cancelled status mappings. */
    @Test
    void compactionOutcomeMapsAppliedAndSkipped() {
        CompactionDetails details = new CompactionDetails(
                CompactionDetails.CURRENT_VERSION,
                "MANUAL",
                "deterministic",
                null,
                false,
                4,
                2,
                "ESTIMATED",
                12L,
                "保留结论",
                Usage.ZERO);
        CompactionPayload payload = new CompactionPayload("entry-2", "摘要", 500L, 120L, details);
        CompactionOutcome applied = CompactionOutcome.applied(payload, Usage.ZERO, Duration.ofMillis(12));
        CompactResponse appliedView = DemoViewMapper.compactionOutcome(applied, "MANUAL");
        assertThat(appliedView.compacted()).isTrue();
        assertThat(appliedView.status()).isEqualTo("APPLIED");
        assertThat(appliedView.savedTokens()).isEqualTo(380L);
        assertThat(appliedView.reason()).isEqualTo("APPLIED");
        assertThat(appliedView.skipReason()).isNull();

        CompactionOutcome skipped = CompactionOutcome.skipped(
                CompactionOutcome.SkipReason.NOTHING_TO_COMPACT, Usage.ZERO, Duration.ZERO);
        CompactResponse skippedView = DemoViewMapper.compactionOutcome(skipped, "MANUAL");
        assertThat(skippedView.compacted()).isFalse();
        assertThat(skippedView.status()).isEqualTo("SKIPPED");
        assertThat(skippedView.skipReason()).isEqualTo("NOTHING_TO_COMPACT");

        CompactionOutcome failed = CompactionOutcome.failed(
                "summary timeout", Usage.ZERO, Duration.ofMillis(50));
        CompactResponse failedView = DemoViewMapper.compactionOutcome(failed, "MANUAL");
        assertThat(failedView.compacted()).isFalse();
        assertThat(failedView.status()).isEqualTo("FAILED");
        assertThat(failedView.reason()).isEqualTo("summary timeout");
        assertThat(failedView.skipReason()).isNull();

        CompactionOutcome cancelled = CompactionOutcome.cancelled(
                "operator cancelled", Usage.ZERO, Duration.ofMillis(20));
        CompactResponse cancelledView = DemoViewMapper.compactionOutcome(cancelled, "MANUAL");
        assertThat(cancelledView.compacted()).isFalse();
        assertThat(cancelledView.status()).isEqualTo("CANCELLED");
        assertThat(cancelledView.reason()).isEqualTo("operator cancelled");
        assertThat(cancelledView.skipReason()).isNull();
    }

    /** Verifies persisted attachment metadata and exact finalEntryId structured output attachment. */
    @Test
    void messageViewExtractsAttachmentsAndStructuredOutput() {
        var reference = new io.github.kongweiguang.ja.agent.session.attachment.AttachmentRef(
                "att-1", MediaModality.IMAGE, "image/png", null, 4L, "a".repeat(64));
        UserMessage user = new UserMessage(
                List.of(TextContent.of("查看这张图"), new ImageContent("AAAA", "image/png")),
                Instant.parse("2026-12-22T08:00:00Z"));
        SessionEntry userEntry = new SessionEntry(
                "entry-u", "session-1", null, 1L, EntryType.MESSAGE,
                MessageCodec.toJson(user, ignored -> reference),
                Instant.parse("2026-12-22T08:00:00Z"));
        MessageView userView = DemoViewMapper.message(userEntry, "session-1", Map.of());
        assertThat(userView.attachments()).hasSize(1);
        assertThat(userView.attachments().getFirst().previewUrl())
                .isEqualTo("/api/v1/sessions/session-1/attachments/att-1");

        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        AssistantMessage assistant = new AssistantMessage(
                List.of(TextContent.of("done")),
                "mock", "mock", "test-model", null, Usage.ZERO, StopReason.STOP,
                null, now, Duration.ZERO);
        SessionEntry assistantEntry = new SessionEntry(
                "entry-final", "session-1", null, 2L, EntryType.MESSAGE,
                MessageCodec.toJson(assistant), now);
        StructuredOutputView output = DemoViewMapper.structuredOutput(
                sampleStoredRun(JsonObject.builder().put("orderId", "ORD-1").build(),
                        DemoOutputContracts.ORDER_ANALYSIS_ID, now));
        assertThat(DemoViewMapper.message(assistantEntry, "session-1", Map.of("entry-final", output))
                .structuredOutput()).isSameAs(output);
        assertThat(DemoViewMapper.message(assistantEntry, "session-1", Map.of("other", output))
                .structuredOutput()).isNull();
    }

    /** Verifies childRun uses valid JSON for structured output and falls back to plain-text summaries. */
    @Test
    void childRunSerializesJsonProperlyAndFallsBackToPlainTextSummary() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        StoredRun structured = sampleStoredRun(
                JsonObject.builder().put("verdict", "PASS").build(),
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                now);
        DemoApiModels.ChildRunView structuredView = DemoViewMapper.childRun(structured, "ignored");
        assertThat(structuredView.summary()).isEqualTo("{\"verdict\":\"PASS\"}");
        assertThat(structuredView.summary()).doesNotContain("JsonObject[");

        StoredRun plainText = sampleStoredRun(null, null, now);
        DemoApiModels.ChildRunView plainView = DemoViewMapper.childRun(plainText, "风险审核通过：低风险");
        assertThat(plainView.summary()).isEqualTo("风险审核通过：低风险");
        assertThat(plainView.title()).isEqualTo("订单助手");

        DemoApiModels.ChildRunView titledView = DemoViewMapper.childRun(
                plainText, "核验 ORD-1025 风险", "VERDICT: PASS");
        assertThat(titledView.title()).isEqualTo("核验 ORD-1025 风险");
        assertThat(titledView.title()).isNotEqualTo(titledView.profileId());
    }

    /** Verifies structuredOutput honors overridden effective strategy and correction attempts. */
    @Test
    void structuredOutputUsesActualStrategyAndCorrectionAttempts() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        StoredRun stored = sampleStoredRun(
                JsonObject.builder().put("orderId", "ORD-1025").put("amount", "68.00").build(),
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                now);
        StructuredOutputView view = DemoViewMapper.structuredOutput(stored, "TOOL_FALLBACK", 2);
        assertThat(view.strategyUsed()).isEqualTo("TOOL_FALLBACK");
        assertThat(view.correctionAttempts()).isEqualTo(2);
    }

    /** Verifies approval summaries, unknown-outcome arguments, and tool calls redact secrets recursively. */
    @Test
    void projectedArgumentsRecursivelySanitizeSensitiveFields() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        RunKey runKey = RunKey.of(SessionKey.of("session-1"), "run-1");
        JsonObject leakyArgs = JsonObject.builder()
                .put("orderId", "ORD-1024")
                .put("apiKey", "sk-secret-value-12345")
                .put("nested", JsonObject.builder()
                        .put("password", "hunter2")
                        .put("note", "Bearer my-jwt-token")
                        .build())
                .build();
        SuspensionItem approval = new SuspensionItem(
                "item-1", 0, "intent-1",
                new ApprovalRequest("call-1", "refund_order", leakyArgs, "需人工确认"),
                now.plusSeconds(3600), ItemState.PENDING, null, null, null, null);
        SuspensionBatch batch = new SuspensionBatch(
                "batch-1", runKey, 1L, SuspensionState.OPEN, List.of(approval), now, null);

        SuspensionBatchView mappedBatch = DemoViewMapper.suspensionBatch(batch);
        Map<String, Object> summary = mappedBatch.items().getFirst().approval().argumentSummary();
        assertThat(summary.get("orderId")).isEqualTo("ORD-1024");
        assertThat(String.valueOf(summary.get("apiKey")))
                .doesNotContain("sk-secret-value-12345")
                .isEqualTo(io.github.kongweiguang.ja.agent.suspension.DefaultApprovalArgumentProjector.REDACTED);
        assertThat(summary.get("nested").toString())
                .doesNotContain("hunter2")
                .doesNotContain("my-jwt-token");

        ToolIntent intent = new ToolIntent(
                runKey, "batch-1", 0, "call-1", "refund_order", leakyArgs, "hash-1",
                ReplayPolicy.NEVER, "exec-1", ToolIntentState.OUTCOME_UNKNOWN, 1, 1L,
                null, null, null, now, ToolOrigin.local(), null);
        UnknownOutcomeView outcomeView = DemoViewMapper.unknownOutcome(
                new DemoRuntimeManager.UnknownOutcomeDetail(intent, 2L, null, "hint"));
        assertThat(String.valueOf(outcomeView.argumentSummary().get("apiKey")))
                .doesNotContain("sk-secret-value-12345")
                .isEqualTo(io.github.kongweiguang.ja.agent.suspension.DefaultApprovalArgumentProjector.REDACTED);
        assertThat(outcomeView.argumentSummary().get("nested").toString())
                .doesNotContain("hunter2")
                .doesNotContain("my-jwt-token");

        JsonObject assistantPayload = JsonObject.builder()
                .put("type", "assistant")
                .put("content", io.github.kongweiguang.ja.ai.json.JsonArray.of(
                        JsonObject.builder()
                                .put("type", "tool-call")
                                .put("id", "tc-1")
                                .put("name", "refund_order")
                                .put("arguments", leakyArgs)
                                .build()))
                .build();
        SessionEntry entry = new SessionEntry(
                "entry-a", "session-1", null, 1L, EntryType.MESSAGE, assistantPayload, now);
        MessageView message = DemoViewMapper.message(entry, "session-1", Map.of());
        assertThat(message.toolCalls()).hasSize(1);
        assertThat(message.toolCalls().getFirst().arguments().toString())
                .doesNotContain("sk-secret-value-12345")
                .doesNotContain("hunter2")
                .doesNotContain("my-jwt-token");
    }

    /** Verifies OUTCOME_UNKNOWN and SUSPENDED never expose a subscribable activeRunId across refreshes. */
    @Test
    void projectRunSlotsParksOutcomeUnknownAndSuspendedRuns() {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        io.github.kongweiguang.ja.agent.session.SessionSnapshot snapshotWithActive =
                new io.github.kongweiguang.ja.agent.session.SessionSnapshot(
                        SessionKey.of("session-1"), 1L, "entry-1", "run-1", "title", Map.of(), now, now, null);

        StoredRun unknown = sampleStoredRunWithState(RunState.OUTCOME_UNKNOWN, now);
        assertThat(DemoViewMapper.projectRunSlots(snapshotWithActive, unknown))
                .containsExactly(null, "run-1");

        StoredRun suspended = sampleStoredRunWithState(RunState.SUSPENDED, now);
        assertThat(DemoViewMapper.projectRunSlots(snapshotWithActive, suspended))
                .containsExactly(null, "run-1");

        StoredRun running = sampleStoredRunWithState(RunState.RUNNING, now);
        assertThat(DemoViewMapper.projectRunSlots(snapshotWithActive, running))
                .containsExactly("run-1", null);

        StoredRun cancelRequested = sampleStoredRunWithState(RunState.CANCEL_REQUESTED, now);
        assertThat(DemoViewMapper.projectRunSlots(snapshotWithActive, cancelRequested))
                .containsExactly("run-1", null);

        StoredRun completed = sampleStoredRunWithState(RunState.COMPLETED, now);
        assertThat(DemoViewMapper.projectRunSlots(snapshotWithActive, completed))
                .containsExactly(null, null);
    }

    private static StoredRun sampleStoredRunWithState(RunState state, Instant now) {
        StoredRun base = sampleStoredRun(null, null, now);
        return sampleStoredRunWithCancellation(state, base.cancellation(), now);
    }

    /** Creates one stored-run fixture with an explicit cancellation intent for projection checks. */
    private static StoredRun sampleStoredRunWithCancellation(
            RunState state, CancellationIntent cancellation, Instant now) {
        StoredRun base = sampleStoredRun(null, null, now);
        return new StoredRun(
                base.key(),
                state,
                base.phase(),
                base.revision(),
                base.fence(),
                base.firstEntryId(),
                base.finalEntryId(),
                base.profile(),
                base.accounting(),
                base.outputContractId(),
                base.outputContractFingerprint(),
                base.parentSessionId(),
                base.parentRunId(),
                base.subrunDepth(),
                base.errorCode(),
                base.errorMessage(),
                base.terminalResultJson(),
                base.createdAt(),
                base.updatedAt(),
                base.completedAt(),
                cancellation);
    }

    private static StoredRun sampleStoredRun(JsonObject resultJson, String contractId, Instant now) {
        SessionKey sessionKey = SessionKey.of("session-1");
        RunProfileSnapshot profile = RunProfileSnapshot.fromProfile(
                RunProfile.builder("order-assistant", ModelRef.mock("demo-model"))
                        .allowedTools(Set.of("query_order"))
                        .mcpServerIds(Set.of())
                        .defaultBudget(RunBudget.unlimited())
                        .toolExecutionPolicy(ToolExecutionPolicy.defaults())
                        .loopGuardPolicy(LoopGuardPolicy.defaults())
                        .cachePolicy(PromptCachePolicy.off())
                        .thinkingLevel(ThinkingLevel.MEDIUM)
                        .subRunPolicy(SubRunPolicy.disabled())
                        .defaultOutputContractId(contractId)
                        .build(),
                "v1",
                "fp-1",
                sessionKey);
        return new StoredRun(
                RunKey.of(sessionKey, "run-1"),
                RunState.COMPLETED,
                ExecutionPhase.FINALIZE_RUN,
                3L,
                null,
                "entry-1",
                "entry-final",
                profile,
                RunAccounting.ZERO,
                contractId,
                contractId == null ? null : "fp-contract",
                null,
                null,
                0,
                null,
                null,
                resultJson,
                now,
                now,
                now,
                null);
    }
}
