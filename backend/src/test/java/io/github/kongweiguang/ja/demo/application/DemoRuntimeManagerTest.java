/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.agent.context.CompactionOutcome;
import io.github.kongweiguang.ja.agent.context.CompactionRequest;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.execution.intent.OutcomeDisposition;
import io.github.kongweiguang.ja.agent.governance.CostPolicy;
import io.github.kongweiguang.ja.agent.governance.MoneyAmount;
import io.github.kongweiguang.ja.agent.profile.RunProfile;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.store.AgentStore;
import io.github.kongweiguang.ja.agent.store.CancellationIntent;
import io.github.kongweiguang.ja.agent.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.store.command.SuspensionSubmitResult;
import io.github.kongweiguang.ja.agent.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.suspension.SuspensionKind;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.agent.tool.ToolFlags;
import io.github.kongweiguang.ja.agent.tool.ToolResult;
import io.github.kongweiguang.ja.agent.tool.ToolUpdateSink;
import io.github.kongweiguang.ja.agent.store.local.InMemoryAgentStore;
import io.github.kongweiguang.ja.agent.tool.internal.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.agent.delivery.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.ai.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.model.DocumentContent;
import io.github.kongweiguang.ja.ai.model.ModelApi;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import io.github.kongweiguang.ja.ai.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.stream.CancellationToken;
import io.github.kongweiguang.ja.ai.stream.EventStream;
import io.github.kongweiguang.ja.ai.stream.ModelEventSink;
import io.github.kongweiguang.ja.ai.http.OkHttpTransport;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.provider.MockModelProvider;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.agent.mcp.McpExtension;
import io.github.kongweiguang.ja.agent.skills.SkillCatalog;
import io.github.kongweiguang.ja.agent.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.agent.spring.properties.JaAgentProperties;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.IOException;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.function.Predicate;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.mock.env.MockEnvironment;

/**
 * Clean-slate Ja 1.0 tests for {@link DemoRuntimeManager}: profiles, unified suspensions,
 * operator tenant isolation, child runs, structured output, attachments, and {@code OUTCOME_UNKNOWN}
 * drill reconciliation.
 *
 * @author kongweiguang
 */
class DemoRuntimeManagerTest {
    private static final DemoOperatorContext DEFAULT_OP = DemoOperatorContext.defaultOperator();

    /** Registers all three frozen role profiles with expected tool allowlists and defaults. */
    @Test
    void registersOrderAssistantRiskReviewerAndGeneralAssistantProfiles() throws Exception {
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            var profiles = harness.manager().profiles();
            assertThat(profiles).extracting(profile -> profile.id())
                    .containsExactly("order-assistant", "risk-reviewer", "general-assistant");
            assertThat(profiles.get(0).defaultOutputContractId())
                    .isEqualTo(DemoOutputContracts.ORDER_ANALYSIS_ID);
            assertThat(profiles.get(1).allowedTools())
                    .containsExactlyInAnyOrder("query_order", "check_inventory", "calculate");
        }
    }

    /** P0-06: saved System Prompt is composed into all three registered profiles. */
    @Test
    void savedSystemPromptIsComposedIntoAllThreeProfiles() throws Exception {
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String customPrompt = "CUSTOM-PROFILE-PROMPT-2026";
            RuntimeConfigUpdate update = new RuntimeConfigUpdate(
                    RuntimeConfig.DEMO_MODE,
                    null,
                    null,
                    null,
                    null,
                    ThinkingLevel.MEDIUM,
                    customPrompt,
                    null,
                    null,
                    null,
                    null);
            DemoRuntimeManager.RuntimeSnapshot snapshot = manager.updateConfigSnapshot(update);

            assertThat(snapshot.config().systemPrompt()).isEqualTo(customPrompt);
            assertThat(manager.profiles())
                    .hasSize(3)
                    .allSatisfy(profile -> {
                        assertThat(profile.systemPrompt()).contains(customPrompt);
                        assertThat(profile.systemPrompt()).contains("你是");
                    });
        }
    }

    /** P1-07: updateConfigSnapshot returns config, credentials, and capabilities atomically. */
    @Test
    void updateConfigSnapshotReturnsAtomicConfigCredentialsAndCapabilities() throws Exception {
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            RuntimeConfigUpdate update = new RuntimeConfigUpdate(
                    RuntimeConfig.LIVE_MODE,
                    "custom-gateway",
                    ModelApi.OPENAI_COMPLETIONS,
                    "gpt-4o",
                    "https://gateway.example.com/v1",
                    ThinkingLevel.HIGH,
                    "CUSTOM-PROMPT",
                    ToolExecutionMode.PARALLEL,
                    12,
                    "sk-test-atomic-key",
                    null);

            DemoRuntimeManager.RuntimeSnapshot snapshot = manager.updateConfigSnapshot(update);

            assertThat(snapshot.config().provider()).isEqualTo("custom-gateway");
            assertThat(snapshot.config().model()).isEqualTo("gpt-4o");
            assertThat(snapshot.credentials().status().hasApiKey()).isTrue();
            assertThat(snapshot.credentials().status().apiKeySource()).isEqualTo("manual");
            assertThat(snapshot.modelCapabilities().nativeJsonSchema()).isFalse();
            assertThat(snapshot.modelCapabilities().inputModalities())
                    .doesNotContain(io.github.kongweiguang.ja.ai.model.MediaModality.IMAGE);
            assertThat(snapshot.modelCapabilities())
                    .isEqualTo(manager.currentSnapshot().modelCapabilities());
        }
    }

    /** Updates session title before start, suspends on approval, rejects stale CAS, and executes once. */
    @Test
    void titlePrecedesPromptAndApprovalResumeExecutesToolOnce() throws Exception {
        AtomicInteger executions = new AtomicInteger();
        AgentTool refundTool = refundTool(executions);
        TestProvider provider = new TestProvider(request -> {
            MockModelProvider mock = new MockModelProvider();
            boolean afterToolResult = request.messages().stream()
                    .anyMatch(ToolResultMessage.class::isInstance);
            if (afterToolResult) {
                mock.enqueueText("refund completed");
            } else {
                mock.enqueueToolCall(
                        "call-1", "refund_order",
                        JsonObject.builder().put("orderId", "O-1001").put("amount", 10.0).put("reason", "ok").build());
            }
            return mock;
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of(refundTool))) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, DEFAULT_OP).sessionId();
            String prompt = "演示一笔退款审批";
            DemoRuntimeManager.RunSubmissionResult started = manager.startOrEnqueueRun(
                    sessionId, prompt, List.of(), "general-assistant", null, "approval-op-1",
                    "start", null, null, null, false, DEFAULT_OP);
            String runId = started.run().runId();

            assertThat(manager.session(sessionId, DEFAULT_OP).readActive().session().title()).isEqualTo(prompt);
            SuspensionBatch batch = awaitSuspension(manager, sessionId, runId, DEFAULT_OP);
            assertThat(batch.items()).hasSize(1);
            assertThat(batch.items().getFirst().kind()).isEqualTo(SuspensionKind.APPROVAL);
            assertThat(manager.waitingRunCount()).isEqualTo(1);
            assertThatThrownBy(() -> manager.updateConfig(switchRouteUpdate()))
                    .isInstanceOf(SessionConflictException.class);

            String itemId = batch.items().getFirst().itemId();
            // Stale expectedRevision fails with SUSPENSION_CONFLICT (409).
            assertThatThrownBy(() -> manager.submitSuspensionItem(
                    sessionId, runId, itemId, batch.batchId(), batch.revision() + 99,
                    "stale-op", "APPROVE", "confirmed", null, DEFAULT_OP))
                    .isInstanceOf(JaException.class)
                    .extracting(error -> ((JaException) error).errorCode())
                    .isEqualTo(JaErrorCode.SUSPENSION_CONFLICT);

            SuspensionSubmitResult submitted = manager.submitSuspensionItem(
                    sessionId, runId, itemId, batch.batchId(), batch.revision(),
                    "approve-op-1", "APPROVE", "confirmed", null, DEFAULT_OP);
            assertThat(submitted.becameReady()).isTrue();

            StoredRun completed = awaitTerminal(manager, sessionId, runId, DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(executions).hasValue(1);
            assertThat(manager.waitingRunCount()).isZero();
            assertThat(manager.openSuspension(sessionId, runId, DEFAULT_OP)).isEmpty();
        }
    }

    /** Verifies identical session ids and run ids stay strictly isolated across operator partitions. */
    @Test
    void operatorPartitionIsolatesSessionsAndRuns() throws Exception {
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText("done"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            DemoOperatorContext alice = DemoOperatorContext.authenticated("alice");
            DemoOperatorContext bob = DemoOperatorContext.authenticated("bob");
            String aliceSession = manager.createSession("alice", alice).sessionId();
            String bobSession = manager.createSession("bob", bob).sessionId();

            assertThat(manager.listSessions(alice)).extracting(s -> s.sessionId())
                    .containsExactly(aliceSession);
            assertThat(manager.listSessions(bob)).extracting(s -> s.sessionId())
                    .containsExactly(bobSession);
            assertThatThrownBy(() -> manager.session(aliceSession, bob))
                    .isInstanceOf(DemoNotFoundException.class);

            StoredRun run = manager.startOrEnqueueRun(
                    aliceSession, "hello", List.of(), "general-assistant", null, "alice-op",
                    "start", null, null, null, false, alice).run();
            assertThatThrownBy(() -> manager.requireRun(aliceSession, run.runId(), bob))
                    .isInstanceOf(DemoNotFoundException.class);
            assertThat(manager.requireRun(aliceSession, run.runId(), alice).runId())
                    .isEqualTo(run.runId());
            awaitTerminal(manager, aliceSession, run.runId(), alice);
        }
    }

    /** Verifies the flagship OUTCOME_UNKNOWN drill records one voucher and reconciles via CONFIRM_SUCCEEDED. */
    @Test
    void outcomeUnknownDrillLeavesSingleLedgerRowAfterConfirmSucceeded() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(backendTools);
        try (Harness harness = Harness.create(
                new InMemoryAgentStore(), new DemoSimulatedProvider(), tools, backendTools, ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("flagship drill", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId,
                    "订单退款分析 ORD-20261221-1024",
                    List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID,
                    DemoOutputContracts.ORDER_ANALYSIS_ID,
                    "drill-op-1",
                    "start",
                    null,
                    null,
                    null,
                    true,
                    DEFAULT_OP).run();
            String runId = started.runId();

            // Step 1: resolve ask_user (USER_INPUT).
            SuspensionBatch inputBatch = awaitSuspension(manager, sessionId, runId, DEFAULT_OP);
            var inputItem = inputBatch.items().getFirst();
            assertThat(inputItem.kind()).isEqualTo(SuspensionKind.USER_INPUT);
            manager.submitSuspensionItem(
                    sessionId, runId, inputItem.itemId(), inputBatch.batchId(), inputBatch.revision(),
                    "answer-input-1", null, null,
                    Map.of("refundReason", "商品破损", "refundMethod", "STORE_CREDIT"),
                    DEFAULT_OP);

            // Step 2: approve refund_order (after risk-reviewer child finishes).
            SuspensionBatch approvalBatch = awaitApprovalBatch(manager, sessionId, runId, DEFAULT_OP);
            var approvalItem = approvalBatch.items().getFirst();
            manager.submitSuspensionItem(
                    sessionId, runId, approvalItem.itemId(), approvalBatch.batchId(), approvalBatch.revision(),
                    "approve-refund-1", "APPROVE", "ok", null, DEFAULT_OP);

            // Step 3: wait for OUTCOME_UNKNOWN with real committed ledger voucher.
            StoredRun unknownRun = awaitState(manager, sessionId, runId, RunState.OUTCOME_UNKNOWN, DEFAULT_OP);
            assertThat(unknownRun.state()).isEqualTo(RunState.OUTCOME_UNKNOWN);
            assertThat(ledger.totalCount()).isEqualTo(1);
            assertThat(manager.unknownOutcomeRunCount()).isEqualTo(1);

            List<DemoRuntimeManager.UnknownOutcomeDetail> outcomes =
                    manager.listUnknownOutcomes(sessionId, runId, DEFAULT_OP);
            assertThat(outcomes).hasSize(1);
            DemoRuntimeManager.UnknownOutcomeDetail detail = outcomes.getFirst();
            assertThat(detail.ledgerRecord()).isNotNull();
            assertThat(detail.ledgerRecord().refundId()).startsWith("RF-");
            assertThat(detail.ledgerRecord().executionKey()).isEqualTo(detail.intent().executionKey());
            assertThat(detail.ledgerRecord().refundMethod()).isEqualTo("STORE_CREDIT");

            // Step 4: resolve with CONFIRM_SUCCEEDED — must NOT execute refund_order a second time.
            manager.resolveUnknownOutcome(
                    sessionId,
                    runId,
                    detail.intent().intentId(),
                    detail.intent().batchId(),
                    detail.intent().callIndex(),
                    detail.revision(),
                    OutcomeDisposition.CONFIRM_SUCCEEDED,
                    "Ledger voucher verified",
                    "resolve-op-1",
                    null,
                    DEFAULT_OP);

            StoredRun completed = awaitTerminal(manager, sessionId, runId, DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(ledger.totalCount()).isEqualTo(1);
            assertThat(manager.unknownOutcomeRunCount()).isZero();

            String reconciledToolPayload = manager.session(sessionId, DEFAULT_OP)
                    .readActive()
                    .activeEntries()
                    .stream()
                    .map(entry -> entry.payload())
                    .filter(JsonObject.class::isInstance)
                    .map(JsonObject.class::cast)
                    .filter(payload -> "refund_order".equals(payload.getString("toolName")))
                    .map(payload -> new JacksonJsonCodec().toJson(payload))
                    .findFirst()
                    .orElseThrow();
            assertThat(reconciledToolPayload)
                    .contains("\\\"refundMethod\\\":\\\"STORE_CREDIT\\\"")
                    .contains("\\\"reconciled\\\":true");
        }
    }

    /** Produces a validated structured output snapshot and survives store-backed reconstruction. */
    @Test
    void structuredRunProducesDurableOutputSnapshot() throws Exception {
        String json = "{\"title\":\"Order outage\",\"severity\":\"high\","
                + "\"findings\":[\"timeouts\"],\"suggestions\":[\"rollback\"]}";
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText(json));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId,
                    "生成事件分析报告",
                    List.of(),
                    "general-assistant",
                    DemoOutputContracts.INCIDENT_REPORT_ID,
                    "structured-op-1",
                    "start",
                    null,
                    null,
                    null,
                    false,
                    DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(completed.outputContractId()).isEqualTo(DemoOutputContracts.INCIDENT_REPORT_ID);
            assertThat(completed.terminalResultJson()).isNotNull();
            assertThat(completed.terminalResultJson().getString("title")).isEqualTo("Order outage");
        }
    }

    /** Accepts attachment-only input and sends the document block to the model. */
    @Test
    void attachmentOnlyRunSendsDocumentContent() throws Exception {
        AtomicReference<CompletionRequest> captured = new AtomicReference<>();
        TestProvider provider = new TestProvider(request -> {
            captured.set(request);
            return new MockModelProvider().enqueueText("attachment received");
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, DEFAULT_OP).sessionId();
            String base64 = Base64.getEncoder().encodeToString("hello".getBytes(StandardCharsets.UTF_8));
            DocumentContent document = new DocumentContent(base64, "text/plain", "note.txt");
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, null, List.of(document), "general-assistant", null, "att-op-1",
                    "start", null, null, null, false, DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(captured.get()).isNotNull();
            assertThat(captured.get().messages().stream()
                    .filter(UserMessage.class::isInstance)
                    .map(UserMessage.class::cast)
                    .flatMap(user -> user.content().stream())
                    .anyMatch(DocumentContent.class::isInstance)).isTrue();
        }
    }

    /** Spawns a risk-reviewer child run, waits for it, and cancels a slow child run. */
    @Test
    void childRunSpawnWaitAndCancelWorkWithRiskReviewerProfile() throws Exception {
        TestProvider provider = new TestProvider(request -> {
            String text = request.messages().toString();
            if (text.contains("slow-child")) {
                return new MockModelProvider()
                        .enqueueDelay(Duration.ofSeconds(5))
                        .enqueueText("late");
            }
            return new MockModelProvider().enqueueText("risk review ok");
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, DEFAULT_OP).sessionId();
            StoredRun parent = manager.startOrEnqueueRun(
                    sessionId, "parent task", List.of(), "general-assistant", null, "parent-op",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, parent.runId(), DEFAULT_OP);

            StoredRun child = manager.spawnChild(
                    sessionId, parent.runId(), "review ORD-1",
                    DemoRuntimeManager.RISK_REVIEWER_PROFILE_ID, "background", false, null, DEFAULT_OP);
            assertThat(child.profile().profileId()).isEqualTo("risk-reviewer");
            var waited = manager.waitChildren(
                    sessionId, parent.runId(), List.of(child.runId()), true, 10, DEFAULT_OP);
            assertThat(waited.timedOut()).isFalse();
            assertThat(waited.outcomes()).hasSize(1);
            assertThat(manager.listChildren(sessionId, parent.runId(), DEFAULT_OP))
                    .extracting(StoredRun::runId)
                    .containsExactly(child.runId());

            // P2-03: Internal child sessions are hidden from listSessions but directly readable.
            assertThat(manager.listSessions(DEFAULT_OP))
                    .extracting(s -> s.sessionId())
                    .containsExactly(sessionId)
                    .doesNotContain(child.sessionId());
            assertThat(manager.session(child.sessionId(), DEFAULT_OP).sessionId())
                    .isEqualTo(child.sessionId());

            // P2-04: Plain-text child run summary is extracted from finalEntryId.
            StoredRun completedChild = manager.store().findRun(child.key()).orElseThrow();
            assertThat(manager.childRunSummary(completedChild)).contains("risk review ok");

            // P2-05: eligibleParentRunId matches spawnChild eligibility.
            assertThat(manager.eligibleParentRunId(manager.store().listRuns(DEFAULT_OP.sessionKey(sessionId))))
                    .contains(parent.runId());

            StoredRun slowChild = manager.spawnChild(
                    sessionId, parent.runId(), "slow-child task",
                    DemoRuntimeManager.RISK_REVIEWER_PROFILE_ID, "background", false, null, DEFAULT_OP);
            var cancelled = manager.cancelChild(
                    sessionId, parent.runId(), slowChild.runId(), "operator stop", DEFAULT_OP);
            assertThat(cancelled.newlyRequested()).isTrue();
            assertThat(cancelled.state()).isIn(RunState.CANCEL_REQUESTED.name(), RunState.CANCELLED.name());
            assertThat(cancelled.cancelled()).isEqualTo(RunState.CANCELLED.name().equals(cancelled.state()));
            assertThat(cancelled.terminal()).isEqualTo(cancelled.cancelled());

            // Cancelling an already-terminal child reports truthful non-cancelled terminal metadata.
            var alreadyDone = manager.cancelChild(
                    sessionId, parent.runId(), child.runId(), "too late", DEFAULT_OP);
            assertThat(alreadyDone.state()).isEqualTo(RunState.COMPLETED.name());
            assertThat(alreadyDone.cancelled()).isFalse();
            assertThat(alreadyDone.newlyRequested()).isFalse();
            assertThat(alreadyDone.terminal()).isTrue();
        }
    }

    /**
     * Verifies Ja delegation parent states stay consistent in the session detail selector and at
     * child admission, including live runs whose cancellation intent has not changed their state.
     */
    @Test
    void failedCancelledUnknownAndCancelIntentParentsAreRejected() throws Exception {
        AgentStore delegate = new InMemoryAgentStore();
        AtomicReference<StoredRun> replacement = new AtomicReference<>();
        AgentStore stateOverlay = overridingRunStore(delegate, replacement);
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("done"));
        try (Harness harness = Harness.create(stateOverlay, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("parent-eligibility", DEFAULT_OP).sessionId();
            StoredRun parent = manager.startOrEnqueueRun(
                    sessionId, "parent", List.of(), "general-assistant", null, "eligibility-parent",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, parent.runId(), DEFAULT_OP);
            assertThat(manager.eligibleParentRunId(List.of(parent))).contains(parent.runId());

            Instant now = Instant.now();
            CancellationIntent cancellation = new CancellationIntent(
                    "cancel-parent", "operator", "stop", now);
            List<StoredRun> rejected = List.of(
                    copyRunWithState(parent, RunState.FAILED, null),
                    copyRunWithState(parent, RunState.CANCELLED, null),
                    copyRunWithState(parent, RunState.OUTCOME_UNKNOWN, null),
                    copyRunWithState(parent, RunState.RUNNING, cancellation));
            for (StoredRun candidate : rejected) {
                replacement.set(candidate);
                assertThat(DemoRuntimeManager.isEligibleDelegationParent(candidate)).isFalse();
                assertThat(manager.eligibleParentRunId(List.of(candidate))).isEmpty();
                assertThat(manager.childSpawnEligibilityError(candidate)).isPresent();
                assertThatThrownBy(() -> manager.spawnChild(
                        sessionId, parent.runId(), "must not start", null, null, false, null, DEFAULT_OP))
                        .isInstanceOf(SessionConflictException.class);
                if (candidate.state() == RunState.RUNNING && candidate.isCancelRequested()) {
                    assertThat(DemoRuntimeManager.isEligibleRunCommandTarget(candidate)).isFalse();
                }
            }
            replacement.set(null);
        }
    }

    /** Verifies CostEstimator covers every maxCost profile and order-assistant runs via defaults. */
    @Test
    void costEstimatorCoversAllMaxCostProfilesAndSupportsProfileDefaults() throws Exception {
        String orderJson = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":10.00,\"risks\":[]}";
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText(orderJson));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            assertThat(manager.currentRuntime().costPolicy()).isEqualTo(CostPolicy.REQUIRE_PRICING);
            var estimator = manager.currentRuntime().costEstimator();
            for (RunProfile profile : manager.profiles()) {
                assertThat(profile.defaultBudget().maxCost()).isNotNull();
                Optional<MoneyAmount> estimate = estimator.estimate(
                        profile.defaultModel(), new Usage(1_000L, 500L, 0L, 0L, 0L, 1_500L));
                assertThat(estimate).isPresent();
                assertThat(estimate.get().currency()).isEqualTo(profile.defaultBudget().maxCost().currency());
                assertThat(estimate.get().amount()).isPositive();
            }

            // Starts order-assistant without explicit outputContractId (uses startWithProfileDefaults).
            String sessionId = manager.createSession("profile-defaults", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "order analysis", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID, null, "profile-default-op-1",
                    "start", null, null, null, false, DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(completed.outputContractId()).isEqualTo(DemoOutputContracts.ORDER_ANALYSIS_ID);
            assertThat(completed.accounting().estimatedCost()).isNotNull();
        }
    }

    /** Verifies unified CANCEL command returns truthful CANCEL_REQUESTED vs terminal metadata. */
    @Test
    void sendCommandCancelReturnsTruthfulCancelResult() throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider()
                .enqueueDelay(Duration.ofSeconds(5))
                .enqueueText("late"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("cancel-truth", DEFAULT_OP).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, "slow run", List.of(), "general-assistant", null, "cancel-op-start",
                    "start", null, null, null, false, DEFAULT_OP).run();

            var cancelRes = manager.sendCommand(
                    sessionId, run.runId(), "CANCEL", null, "operator cancel", "cancel-cmd-1", DEFAULT_OP);
            assertThat(cancelRes.accepted()).isTrue();
            assertThat(cancelRes.newlyRequested()).isTrue();
            assertThat(cancelRes.state()).isIn(RunState.CANCEL_REQUESTED.name(), RunState.CANCELLED.name());
            assertThat(cancelRes.terminal()).isEqualTo(RunState.CANCELLED.name().equals(cancelRes.state()));

            StoredRun settled = awaitTerminal(manager, sessionId, run.runId(), DEFAULT_OP);
            var replayTerminal = manager.sendCommand(
                    sessionId, settled.runId(), "CANCEL", null, "after terminal", "cancel-cmd-2", DEFAULT_OP);
            assertThat(replayTerminal.state()).isEqualTo(settled.state().name());
            assertThat(replayTerminal.newlyRequested()).isFalse();
            assertThat(replayTerminal.terminal()).isTrue();
        }
    }

    /**
     * Verifies {@code lifecycleLock} is NOT held while {@code startOrEnqueueRun} waits inside
     * admission/start so hot-swap ({@code updateConfig}) and shutdown ({@code close}) never deadlock.
     */
    @Test
    void startOrEnqueueRunDoesNotHoldLifecycleLockDuringHotSwapOrShutdown() throws Exception {
        CountDownLatch enteredStart = new CountDownLatch(1);
        CountDownLatch releaseStart = new CountDownLatch(1);
        AgentStore gateStore = blockingStartStore(new InMemoryAgentStore(), enteredStart, releaseStart);
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(gateStore, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("lock-test", DEFAULT_OP).sessionId();
            ExecutorService executor = Executors.newFixedThreadPool(2);
            try {
                Future<?> startFuture = executor.submit(() -> manager.startOrEnqueueRun(
                        sessionId, "hello", List.of(), "general-assistant", null, "lock-op-1",
                        "start", null, null, null, false, DEFAULT_OP));
                assertThat(enteredStart.await(5, TimeUnit.SECONDS)).isTrue();

                // Hot-swap rejects immediately rather than blocking on lifecycleLock.
                assertThatThrownBy(() -> manager.updateConfig(switchRouteUpdate()))
                        .isInstanceOf(SessionConflictException.class);
                assertThat(manager.createSession("concurrent", DEFAULT_OP).sessionId()).isNotBlank();

                // Shutdown acquires lifecycleLock immediately and rejects new sessions before release.
                Future<?> closeFuture = executor.submit(manager::close);
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
                boolean closedRejected = false;
                while (System.nanoTime() < deadline) {
                    try {
                        manager.createSession("after-close", DEFAULT_OP);
                    } catch (JaException error) {
                        closedRejected = true;
                        break;
                    }
                    Thread.sleep(10L);
                }
                assertThat(closedRejected).isTrue();

                releaseStart.countDown();
                startFuture.get(10, TimeUnit.SECONDS);
                closeFuture.get(10, TimeUnit.SECONDS);
            } finally {
                releaseStart.countDown();
                executor.shutdownNow();
            }
        }
    }

    /** Verifies a child-spawn reservation prevents hot-switch during parent admission checks. */
    @Test
    void hotSwitchRejectsWhileSpawnChildReservationIsActive() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicBoolean enabled = new AtomicBoolean();
        AgentStore store = blockingStoreCall(
                new InMemoryAgentStore(), "findChildren",
                args -> args != null && args.length == 1 && args[0] instanceof RunKey,
                enabled, entered, release);
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("done"));
        try (Harness harness = Harness.create(store, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("spawn-reservation", DEFAULT_OP).sessionId();
            StoredRun parent = manager.startOrEnqueueRun(
                    sessionId, "parent", List.of(), "general-assistant", null, "spawn-parent",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, parent.runId(), DEFAULT_OP);

            ExecutorService executor = Executors.newSingleThreadExecutor();
            try {
                enabled.set(true);
                Future<StoredRun> spawn = executor.submit(() -> manager.spawnChild(
                        sessionId, parent.runId(), "child", null, null, false, null, DEFAULT_OP));
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> manager.updateConfig(switchRouteUpdate()))
                        .isInstanceOf(SessionConflictException.class);

                release.countDown();
                StoredRun child = spawn.get(10, TimeUnit.SECONDS);
                assertThat(awaitTerminal(manager, child.sessionId(), child.runId(), DEFAULT_OP).state())
                        .isEqualTo(RunState.COMPLETED);
            } finally {
                release.countDown();
                executor.shutdownNow();
            }
        }
    }

    /** Verifies suspension-resume reservations keep hot-switch out until the Ja submission commits. */
    @Test
    void hotSwitchRejectsWhileSuspensionSubmitReservationIsActive() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicBoolean enabled = new AtomicBoolean();
        AgentStore store = blockingStoreCall(
                new InMemoryAgentStore(), "findBatch",
                args -> args != null && args.length == 2 && args[0] instanceof RunKey,
                enabled, entered, release);
        AtomicInteger executions = new AtomicInteger();
        AgentTool refundTool = refundTool(executions);
        TestProvider provider = new TestProvider(request -> {
            MockModelProvider mock = new MockModelProvider();
            if (request.messages().stream().anyMatch(ToolResultMessage.class::isInstance)) {
                mock.enqueueText("done");
            } else {
                mock.enqueueToolCall(
                        "call-1", "refund_order",
                        JsonObject.builder().put("orderId", "O-1003").put("amount", 10.0)
                                .put("reason", "ok").build());
            }
            return mock;
        });
        try (Harness harness = Harness.create(store, provider, List.of(refundTool))) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("suspension-reservation", DEFAULT_OP).sessionId();
            String runId = manager.startOrEnqueueRun(
                    sessionId, "approval task", List.of(), "general-assistant", null,
                    "suspension-reservation-start", "start", null, null, null, false, DEFAULT_OP)
                    .run().runId();
            SuspensionBatch batch = awaitSuspension(manager, sessionId, runId, DEFAULT_OP);
            enabled.set(true);

            ExecutorService executor = Executors.newSingleThreadExecutor();
            try {
                Future<SuspensionSubmitResult> submit = executor.submit(() -> manager.submitSuspensionItem(
                        sessionId, runId, batch.items().getFirst().itemId(), batch.batchId(), batch.revision(),
                        "suspension-reservation-submit", "APPROVE", "approved", null, DEFAULT_OP));
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> manager.updateConfig(switchRouteUpdate()))
                        .isInstanceOf(SessionConflictException.class);

                release.countDown();
                assertThat(submit.get(10, TimeUnit.SECONDS).becameReady()).isTrue();
                assertThat(awaitTerminal(manager, sessionId, runId, DEFAULT_OP).state())
                        .isEqualTo(RunState.COMPLETED);
                assertThat(executions).hasValue(1);
            } finally {
                release.countDown();
                executor.shutdownNow();
            }
        }
    }

    /** Verifies unknown-outcome resolution reserves its generation before reconciliation starts. */
    @Test
    void hotSwitchRejectsWhileUnknownOutcomeResolutionReservationIsActive() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicBoolean enabled = new AtomicBoolean();
        AgentStore store = blockingStoreCall(
                new InMemoryAgentStore(), "findIntents",
                args -> args != null && args.length == 2 && args[0] instanceof RunKey,
                enabled, entered, release);
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("done"));
        try (Harness harness = Harness.create(store, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("resolution-reservation", DEFAULT_OP).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, "completed fixture", List.of(), "general-assistant", null,
                    "resolution-reservation-start", "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, run.runId(), DEFAULT_OP);
            enabled.set(true);

            ExecutorService executor = Executors.newSingleThreadExecutor();
            try {
                Future<StoredRun> resolution = executor.submit(() -> manager.resolveUnknownOutcome(
                        sessionId, run.runId(), "missing-intent", "missing-batch", 0, run.revision(),
                        OutcomeDisposition.CONFIRM_FAILED, "test probe", "resolution-probe", null, DEFAULT_OP));
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> manager.updateConfig(switchRouteUpdate()))
                        .isInstanceOf(SessionConflictException.class);

                release.countDown();
                assertThatThrownBy(() -> resolution.get(10, TimeUnit.SECONDS))
                        .isInstanceOf(ExecutionException.class);
            } finally {
                release.countDown();
                executor.shutdownNow();
            }
        }
    }

    /** Verifies same-operationKey suspension submission replays idempotently after leaving OPEN. */
    @Test
    void submitSuspensionItemReplaysIdempotentlyAfterBatchLeavesOpen() throws Exception {
        AtomicInteger executions = new AtomicInteger();
        AgentTool refundTool = refundTool(executions);
        TestProvider provider = new TestProvider(request -> {
            MockModelProvider mock = new MockModelProvider();
            if (request.messages().stream().anyMatch(ToolResultMessage.class::isInstance)) {
                mock.enqueueText("done");
            } else {
                mock.enqueueToolCall(
                        "call-1", "refund_order",
                        JsonObject.builder().put("orderId", "O-1002").put("amount", 10.0).put("reason", "ok").build());
            }
            return mock;
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of(refundTool))) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, DEFAULT_OP).sessionId();
            String runId = manager.startOrEnqueueRun(
                    sessionId, "演示一笔退款审批", List.of(), "general-assistant", null, "idem-susp-run",
                    "start", null, null, null, false, DEFAULT_OP).run().runId();
            SuspensionBatch batch = awaitSuspension(manager, sessionId, runId, DEFAULT_OP);
            String itemId = batch.items().getFirst().itemId();

            SuspensionSubmitResult first = manager.submitSuspensionItem(
                    sessionId, runId, itemId, batch.batchId(), batch.revision(),
                    "idem-submit-key", "APPROVE", "ok", null, DEFAULT_OP);
            assertThat(first.becameReady()).isTrue();
            awaitTerminal(manager, sessionId, runId, DEFAULT_OP);

            SuspensionSubmitResult replay = manager.submitSuspensionItem(
                    sessionId, runId, itemId, batch.batchId(), batch.revision(),
                    "idem-submit-key", "APPROVE", "ok", null, DEFAULT_OP);
            assertThat(replay.batch().batchId()).isEqualTo(batch.batchId());
            assertThat(executions).hasValue(1);
        }
    }

    /** Verifies outputMode=NONE produces free text without inheriting order-assistant default contract. */
    @Test
    void outputModeNoneReturnsFreeTextWithoutInheritingProfileDefault() throws Exception {
        TestProvider provider = new TestProvider(request -> {
            assertThat(request.responseFormat()).isNull();
            return new MockModelProvider().enqueueText("plain free text reply");
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("free-text", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "say hello", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID, null, "free-text-op-1",
                    "start", null, null, null, false, "NONE", null, DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(completed.outputContractId()).isNull();
            assertThat(completed.terminalResultJson()).isNull();
        }
    }

    /** Verifies outputStrategy override is honored and recorded in structured output metadata. */
    @Test
    void outputStrategyOverrideIsRecordedAndHonored() throws Exception {
        String json = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":10.00,\"risks\":[]}";
        AtomicReference<CompletionRequest> captured = new AtomicReference<>();
        TestProvider provider = new TestProvider(request -> {
            captured.set(request);
            return new MockModelProvider().enqueueToolCall(
                    "syn-1", "ja_submit_output",
                    new JacksonJsonCodec().parseObject(json));
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("strategy-override", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "order analysis", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID,
                    DemoOutputContracts.ORDER_ANALYSIS_ID,
                    "strategy-op-1", "start", null, null, null, false,
                    "CONTRACT", "TOOL_FALLBACK", DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(captured.get().responseFormat()).isNull();
            assertThat(captured.get().tools()).extracting(ToolDefinition::name)
                    .contains("ja_submit_output");
            var meta = manager.structuredOutputMetadata(completed);
            assertThat(meta.strategyUsed()).isEqualTo("TOOL_FALLBACK");
        }
    }

    /**
     * Completed JDBC runs delete checkpoints on terminal commit; verifies correctionAttempts are
     * preserved from durable {@code output.correction_requested} journal events.
     */
    @Test
    void completedStructuredRunPreservesCorrectionAttemptsFromJournalWhenCheckpointDeleted()
            throws Exception {
        String invalidJson = "{\"orderId\":\"ORD-1\"}";
        String validJson = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":10.00,\"risks\":[]}";
        AtomicInteger calls = new AtomicInteger();
        TestProvider provider = new TestProvider(request -> {
            if (calls.getAndIncrement() == 0) {
                return new MockModelProvider().enqueueToolCall(
                        "syn-bad", "ja_submit_output",
                        new JacksonJsonCodec().parseObject(invalidJson));
            }
            return new MockModelProvider().enqueueToolCall(
                    "syn-ok", "ja_submit_output",
                    new JacksonJsonCodec().parseObject(validJson));
        });
        AgentStore delegate = new InMemoryAgentStore();
        // Simulate JDBC terminal commit deleting the run checkpoint once a run completes.
        AgentStore checkpointlessStore = (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] { AgentStore.class },
                (proxy, method, args) -> {
                    if ("findCheckpoint".equals(method.getName()) && args != null && args.length == 1
                            && args[0] instanceof io.github.kongweiguang.ja.agent.run.RunKey runKey
                            && delegate.findRun(runKey).map(run -> run.state().isTerminal()).orElse(false)) {
                        return Optional.empty();
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
        try (Harness harness = Harness.create(checkpointlessStore, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("correction-journal", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "order analysis", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID,
                    DemoOutputContracts.ORDER_ANALYSIS_ID,
                    "corr-op-1", "start", null, null, null, false,
                    "CONTRACT", "TOOL_FALLBACK", DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(checkpointlessStore.findCheckpoint(completed.key())).isEmpty();

            var meta = manager.structuredOutputMetadata(completed);
            assertThat(meta.correctionAttempts()).isGreaterThanOrEqualTo(1);
            assertThat(meta.strategyUsed()).isEqualTo("TOOL_FALLBACK");
        }
    }

    /**
     * Verifies a transient journal failure returns fallback metadata without caching it, then
     * reloads and caches the complete correction metadata.
     */
    @Test
    void transientJournalReadFailureDoesNotPoisonTerminalMetadataCache() throws Exception {
        String invalidJson = "{\"orderId\":\"ORD-1\"}";
        String validJson = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":10.00,\"risks\":[]}";
        AtomicInteger modelCalls = new AtomicInteger();
        TestProvider provider = new TestProvider(request -> {
            if (modelCalls.getAndIncrement() == 0) {
                return new MockModelProvider().enqueueToolCall(
                        "meta-bad", "ja_submit_output", new JacksonJsonCodec().parseObject(invalidJson));
            }
            return new MockModelProvider().enqueueToolCall(
                    "meta-ok", "ja_submit_output", new JacksonJsonCodec().parseObject(validJson));
        });
        AgentStore delegate = new InMemoryAgentStore();
        AtomicBoolean failNextJournalRead = new AtomicBoolean();
        AtomicInteger journalReads = new AtomicInteger();
        AgentStore flakyStore = (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] {AgentStore.class},
                (proxy, method, args) -> {
                    if ("readAfter".equals(method.getName())) {
                        journalReads.incrementAndGet();
                        if (failNextJournalRead.getAndSet(false)) {
                            throw new IllegalStateException("transient journal read failure");
                        }
                    }
                    if ("findCheckpoint".equals(method.getName()) && args != null && args.length == 1
                            && args[0] instanceof RunKey runKey
                            && delegate.findRun(runKey).map(run -> run.state().isTerminal()).orElse(false)) {
                        return Optional.empty();
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
        try (Harness harness = Harness.create(flakyStore, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("metadata-retry", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "order analysis", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID,
                    DemoOutputContracts.ORDER_ANALYSIS_ID,
                    "metadata-retry-start", "start", null, null, null, false,
                    "CONTRACT", "TOOL_FALLBACK", DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);

            int readsBeforeFailure = journalReads.get();
            failNextJournalRead.set(true);
            var fallback = manager.structuredOutputMetadata(completed);
            assertThat(fallback.strategyUsed()).isEqualTo("TOOL_FALLBACK");
            assertThat(fallback.correctionAttempts()).isZero();
            assertThat(journalReads).hasValue(readsBeforeFailure + 1);

            var recovered = manager.structuredOutputMetadata(completed);
            int readsAfterRecovery = journalReads.get();
            assertThat(recovered.strategyUsed()).isEqualTo("TOOL_FALLBACK");
            assertThat(recovered.correctionAttempts()).isGreaterThanOrEqualTo(1);
            assertThat(readsAfterRecovery).isEqualTo(readsBeforeFailure + 2);
            assertThat(manager.structuredOutputMetadata(completed)).isEqualTo(recovered);
            assertThat(journalReads).hasValue(readsAfterRecovery);
        }
    }

    /**
     * Verifies run acceptance projects durable cancellation intent while the live handle is still
     * running and held inside its model call.
     */
    @Test
    void startOrEnqueueRunProjectsDurableCancellationIntentForRunningHandle() throws Exception {
        CountDownLatch providerEntered = new CountDownLatch(1);
        CountDownLatch releaseProvider = new CountDownLatch(1);
        TestProvider provider = new TestProvider(request -> {
            providerEntered.countDown();
            try {
                if (!releaseProvider.await(5, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Timed out waiting to release test provider");
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Interrupted while holding run in RUNNING", interrupted);
            }
            return new MockModelProvider().enqueueText("done");
        });
        AgentStore delegate = new InMemoryAgentStore();
        CancellationIntent cancellation = new CancellationIntent(
                "cancel-accepted-run", "operator", "pending cancellation", Instant.now());
        AgentStore cancellationOverlay = (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] {AgentStore.class},
                (proxy, method, args) -> {
                    boolean submissionRead = "findRun".equals(method.getName())
                            && Arrays.stream(Thread.currentThread().getStackTrace())
                                    .anyMatch(frame -> DemoRuntimeManager.class.getName()
                                            .equals(frame.getClassName())
                                            && "startOrEnqueueRun".equals(frame.getMethodName()));
                    if (submissionRead) {
                        try {
                            if (!providerEntered.await(5, TimeUnit.SECONDS)) {
                                throw new IllegalStateException("Run did not enter its model call");
                            }
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new IllegalStateException("Interrupted while awaiting running handle", interrupted);
                        }
                    }
                    try {
                        Object result = method.invoke(delegate, args);
                        if (submissionRead && result instanceof Optional<?> found
                                && found.orElse(null) instanceof StoredRun stored) {
                            return Optional.of(copyRunWithState(stored, RunState.RUNNING, cancellation));
                        }
                        return result;
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
        try (Harness harness = Harness.create(cancellationOverlay, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("cancelled-acceptance", DEFAULT_OP).sessionId();
            String runId;
            try {
                DemoRuntimeManager.RunSubmissionResult submitted = manager.startOrEnqueueRun(
                        sessionId, "hold run while accepting", List.of(), "general-assistant", null,
                        "cancelled-acceptance-start", "start", null, null, null, false, DEFAULT_OP);
                runId = submitted.run().runId();
                assertThat(submitted.run().state()).isEqualTo(RunState.RUNNING);
                assertThat(submitted.run().isCancelRequested()).isTrue();
                assertThat(submitted.state()).isEqualTo(RunState.CANCEL_REQUESTED.name());
            } finally {
                releaseProvider.countDown();
            }
            assertThat(awaitTerminal(manager, sessionId, runId, DEFAULT_OP).state())
                    .isEqualTo(RunState.COMPLETED);
        }
    }

    /**
     * Verifies commands targeting a completed run conflict while a later run is live and cannot
     * appear in that later run's model input.
     */
    @Test
    void runScopedSteerAndFollowUpNeverLeakFromRunAToRunB() throws Exception {
        CountDownLatch runBEntered = new CountDownLatch(1);
        CountDownLatch runBRelease = new CountDownLatch(1);
        List<String> seenRunBMessages = java.util.Collections.synchronizedList(new ArrayList<>());
        TestProvider provider = new TestProvider(request -> {
            String rendered = request.messages().toString();
            if (rendered.contains("run-b task")) {
                seenRunBMessages.add(rendered);
                runBEntered.countDown();
                try {
                    if (!runBRelease.await(5, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("Timed out waiting to release Run B");
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("Interrupted while holding Run B", interrupted);
                }
            }
            return new MockModelProvider().enqueueText("done");
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("run-scoped-command", DEFAULT_OP).sessionId();
            StoredRun runA = manager.startOrEnqueueRun(
                    sessionId, "run-a task", List.of(), "general-assistant", null, "run-a-command-start",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, runA.runId(), DEFAULT_OP);

            StoredRun runB = manager.startOrEnqueueRun(
                    sessionId, "run-b task", List.of(), "general-assistant", null, "run-b-command-start",
                    "start", null, null, null, false, DEFAULT_OP).run();
            assertThat(runBEntered.await(5, TimeUnit.SECONDS)).isTrue();

            assertThatThrownBy(() -> manager.sendCommand(
                    sessionId, runA.runId(), "STEER", "late steer from A", null, "late-steer", DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);
            assertThatThrownBy(() -> manager.sendCommand(
                    sessionId, runA.runId(), "FOLLOW_UP", "late follow-up from A", null,
                    "late-follow-up", DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);

            var session = manager.session(sessionId, DEFAULT_OP);
            assertThatThrownBy(() -> session.steer(runA.runId(), UserMessage.text("direct late steer")))
                    .isInstanceOf(SessionConflictException.class);
            assertThatThrownBy(() -> session.followUp(runA.runId(), UserMessage.text("direct late follow-up")))
                    .isInstanceOf(SessionConflictException.class);

            runBRelease.countDown();
            awaitTerminal(manager, sessionId, runB.runId(), DEFAULT_OP);
            assertThat(seenRunBMessages).isNotEmpty();
            assertThat(seenRunBMessages.toString())
                    .doesNotContain("late steer from A")
                    .doesNotContain("late follow-up from A")
                    .doesNotContain("direct late steer")
                    .doesNotContain("direct late follow-up");
        } finally {
            runBRelease.countDown();
        }
    }

    /**
     * Verifies terminal metadata refreshes replay a run journal once and the shared LRU remains
     * bounded when historical revisions accumulate.
     */
    @Test
    void terminalStructuredOutputMetadataUsesBoundedJournalCache() throws Exception {
        String json = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":10.00,\"risks\":[]}";
        AgentStore delegate = new InMemoryAgentStore();
        AtomicInteger journalReads = new AtomicInteger();
        AgentStore countingStore = (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] {AgentStore.class},
                (proxy, method, args) -> {
                    if ("readAfter".equals(method.getName())) {
                        journalReads.incrementAndGet();
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueToolCall(
                "meta-output", "ja_submit_output", new JacksonJsonCodec().parseObject(json)));
        try (Harness harness = Harness.create(countingStore, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("metadata-cache", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "structured report", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID,
                    DemoOutputContracts.ORDER_ANALYSIS_ID,
                    "metadata-cache-start", "start", null, null, null, false,
                    "CONTRACT", "TOOL_FALLBACK", DEFAULT_OP).run();
            StoredRun completed = awaitTerminal(manager, sessionId, started.runId(), DEFAULT_OP);

            int before = journalReads.get();
            var first = manager.structuredOutputMetadata(completed);
            int afterFirst = journalReads.get();
            var second = manager.structuredOutputMetadata(completed);
            assertThat(first).isEqualTo(second);
            assertThat(afterFirst).isGreaterThan(before);
            assertThat(journalReads).hasValue(afterFirst);
        }

        OutputMetadataCache bounded = new OutputMetadataCache();
        DemoRuntimeManager.StructuredOutputMeta metadata =
                new DemoRuntimeManager.StructuredOutputMeta("AUTO", 0);
        for (int index = 0; index <= OutputMetadataCache.DEFAULT_CAPACITY; index++) {
            bounded.getOrComputeIfCacheable(
                    "run-" + index + "@1",
                    () -> new OutputMetadataCache.CacheableMeta(metadata, true));
        }
        assertThat(bounded.size()).isEqualTo(OutputMetadataCache.DEFAULT_CAPACITY);
    }

    /** Verifies legacy POST /runs steer/follow-up routes share idempotency and stale-run conflict checks. */
    @Test
    void legacyStartOrEnqueueSteerAndFollowUpRejectStaleRunAndDeduplicateOperationKey()
            throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider()
                .enqueueDelay(Duration.ofSeconds(5))
                .enqueueText("done"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("legacy-steer-guard", DEFAULT_OP).sessionId();
            StoredRun active = manager.startOrEnqueueRun(
                    sessionId, "slow run", List.of(), "general-assistant", null, "legacy-start-1",
                    "start", null, null, null, false, DEFAULT_OP).run();

            var first = manager.startOrEnqueueRun(
                    sessionId, "focus on latency", List.of(), null, null, "legacy-steer-1",
                    "steer", null, null, null, false, DEFAULT_OP);
            var replay = manager.startOrEnqueueRun(
                    sessionId, "focus on latency", List.of(), null, null, "legacy-steer-1",
                    "steer", null, null, null, false, DEFAULT_OP);
            assertThat(replay.run().runId()).isEqualTo(first.run().runId());
            assertThat(replay.operationKey()).isEqualTo("legacy-steer-1");

            assertThatThrownBy(() -> manager.startOrEnqueueRun(
                    sessionId, "conflicting text", List.of(), null, null, "legacy-steer-1",
                    "steer", null, null, null, false, DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);

            manager.sendCommand(sessionId, active.runId(), "CANCEL", null, "stop", "legacy-cancel", DEFAULT_OP);
            awaitTerminal(manager, sessionId, active.runId(), DEFAULT_OP);

            assertThatThrownBy(() -> manager.startOrEnqueueRun(
                    sessionId, "too late steer", List.of(), null, null, "legacy-steer-2",
                    "steer", null, null, null, false, DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);
            assertThatThrownBy(() -> manager.startOrEnqueueRun(
                    sessionId, "too late follow-up", List.of(), null, null, "legacy-followup-1",
                    "follow-up", null, null, null, false, DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);
        }
    }

    /**
     * Verifies legacy POST /runs steer idempotency stays pinned to Run A after Run A completes
     * and Run B starts, never leaking Run A's steer text into Run B.
     */
    @Test
    void legacySteerRetryAfterRunCompletedAndNewRunStartedDoesNotLeakIntoRunB() throws Exception {
        CountDownLatch runAEntered = new CountDownLatch(1);
        CountDownLatch runARelease = new CountDownLatch(1);
        CountDownLatch runBEntered = new CountDownLatch(1);
        CountDownLatch runBRelease = new CountDownLatch(1);
        List<String> seenRunBMessages = java.util.Collections.synchronizedList(new ArrayList<>());
        TestProvider provider = new TestProvider(request -> {
            String rendered = request.messages().toString();
            if (rendered.contains("run-b task")) {
                seenRunBMessages.add(rendered);
                runBEntered.countDown();
                try {
                    runBRelease.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return new MockModelProvider().enqueueText("run-b done");
            }
            if (rendered.contains("run-a task") && !rendered.contains("steer-A-text")) {
                runAEntered.countDown();
                try {
                    runARelease.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            return new MockModelProvider().enqueueText("run-a done");
        });
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("legacy-steer-boundary", DEFAULT_OP).sessionId();
            StoredRun runA = manager.startOrEnqueueRun(
                    sessionId, "run-a task", List.of(), "general-assistant", null, "run-a-start",
                    "start", null, null, null, false, DEFAULT_OP).run();
            assertThat(runAEntered.await(5, TimeUnit.SECONDS)).isTrue();

            var first = manager.startOrEnqueueRun(
                    sessionId, "steer-A-text", List.of(), null, null, "steer-A",
                    "steer", null, null, null, false, DEFAULT_OP);
            assertThat(first.run().runId()).isEqualTo(runA.runId());

            runARelease.countDown();
            StoredRun completedA = awaitTerminal(manager, sessionId, runA.runId(), DEFAULT_OP);
            assertThat(completedA.state()).isEqualTo(RunState.COMPLETED);

            StoredRun runB = manager.startOrEnqueueRun(
                    sessionId, "run-b task", List.of(), "general-assistant", null, "run-b-start",
                    "start", null, null, null, false, DEFAULT_OP).run();
            assertThat(runBEntered.await(5, TimeUnit.SECONDS)).isTrue();

            var replayed = manager.startOrEnqueueRun(
                    sessionId, "steer-A-text", List.of(), null, null, "steer-A",
                    "steer", null, null, null, false, DEFAULT_OP);
            assertThat(replayed.run().runId()).isEqualTo(runA.runId());
            assertEquals(RunState.COMPLETED.name(), replayed.state());
            assertThat(replayed.operationKey()).isEqualTo("steer-A");

            assertThatThrownBy(() -> manager.startOrEnqueueRun(
                    sessionId, "conflicting-steer-text", List.of(), null, null, "steer-A",
                    "steer", null, null, null, false, DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);

            runBRelease.countDown();
            StoredRun completedB = awaitTerminal(manager, sessionId, runB.runId(), DEFAULT_OP);
            assertThat(completedB.state()).isEqualTo(RunState.COMPLETED);
            assertThat(seenRunBMessages)
                    .hasSize(1)
                    .allSatisfy(msg -> {
                        int runBIndex = msg.indexOf("run-b task");
                        assertThat(runBIndex).isGreaterThanOrEqualTo(0);
                        // Historical Run A turn remains in session context, but no steer-A-text is
                        // injected after Run B starts (and Run B finishes in a single model call).
                        assertThat(msg.substring(runBIndex)).doesNotContain("steer-A-text");
                    });
        } finally {
            runARelease.countDown();
            runBRelease.countDown();
        }
    }

    /**
     * Verifies an explicit TOOL_FALLBACK strategy override survives a simulated restart where the
     * in-memory {@code effectiveOutputStrategies} cache is empty, reconstructing from the durable journal.
     */
    @Test
    void completedStructuredRunPreservesExplicitStrategyOverrideAfterCacheClear() throws Exception {
        String json = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":10.00,\"risks\":[]}";
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueToolCall(
                "syn-restart-1", "ja_submit_output",
                new JacksonJsonCodec().parseObject(json)));
        AgentStore sharedStore = new InMemoryAgentStore();
        String sessionId;
        String runId;
        try (Harness harness = Harness.create(sharedStore, provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            sessionId = manager.createSession("strategy-restart", DEFAULT_OP).sessionId();
            StoredRun started = manager.startOrEnqueueRun(
                    sessionId, "order analysis", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID,
                    DemoOutputContracts.ORDER_ANALYSIS_ID,
                    "strategy-restart-op-1", "start", null, null, null, false,
                    "CONTRACT", "TOOL_FALLBACK", DEFAULT_OP).run();
            runId = started.runId();
            StoredRun completed = awaitTerminal(manager, sessionId, runId, DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(manager.structuredOutputMetadata(completed).strategyUsed())
                    .isEqualTo("TOOL_FALLBACK");
        }
        // Fresh manager backed by the same durable store starts with an empty strategy cache.
        try (Harness restarted = Harness.create(sharedStore, provider, List.of())) {
            StoredRun completed = restarted.manager().requireRun(sessionId, runId, DEFAULT_OP);
            assertThat(completed.state()).isEqualTo(RunState.COMPLETED);
            assertThat(restarted.manager().structuredOutputMetadata(completed).strategyUsed())
                    .isEqualTo("TOOL_FALLBACK");
        }
    }

    /** Verifies STEER/FOLLOW_UP reject stale or finished runs with 409 and deduplicate operationKey retries. */
    @Test
    void sendCommandSteerAndFollowUpRejectStaleRunAndDeduplicateOperationKey() throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider()
                .enqueueDelay(Duration.ofSeconds(5))
                .enqueueText("done"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("steer-guard", DEFAULT_OP).sessionId();
            StoredRun active = manager.startOrEnqueueRun(
                    sessionId, "slow run", List.of(), "general-assistant", null, "steer-start-1",
                    "start", null, null, null, false, DEFAULT_OP).run();

            var first = manager.sendCommand(
                    sessionId, active.runId(), "STEER", "focus on timeouts", null, "steer-key-1", DEFAULT_OP);
            var replay = manager.sendCommand(
                    sessionId, active.runId(), "STEER", "focus on timeouts", null, "steer-key-1", DEFAULT_OP);
            assertThat(first.accepted()).isTrue();
            assertThat(replay).isEqualTo(first);

            // Different text under the same operationKey fails with 409 SessionConflictException.
            assertThatThrownBy(() -> manager.sendCommand(
                    sessionId, active.runId(), "STEER", "different instruction", null, "steer-key-1", DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);

            // Cancel and await terminal, then stale STEER/FOLLOW_UP must fail with 409.
            manager.sendCommand(sessionId, active.runId(), "CANCEL", null, "stop", "steer-cancel", DEFAULT_OP);
            awaitTerminal(manager, sessionId, active.runId(), DEFAULT_OP);
            assertThatThrownBy(() -> manager.sendCommand(
                    sessionId, active.runId(), "STEER", "too late", null, "steer-key-2", DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);
            assertThatThrownBy(() -> manager.sendCommand(
                    sessionId, active.runId(), "FOLLOW_UP", "too late", null, "followup-key-1", DEFAULT_OP))
                    .isInstanceOf(SessionConflictException.class);
        }
    }

    /** Verifies waitChildren rejects unknown or wrong-parent childRunId instead of silently dropping it. */
    @Test
    void waitChildrenRejectsUnknownAndWrongParentChildRunId() throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("wait-guard", DEFAULT_OP).sessionId();
            StoredRun parentA = manager.startOrEnqueueRun(
                    sessionId, "parent A", List.of(), "general-assistant", null, "parent-a",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, parentA.runId(), DEFAULT_OP);
            StoredRun parentB = manager.startOrEnqueueRun(
                    sessionId, "parent B", List.of(), "general-assistant", null, "parent-b",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, parentB.runId(), DEFAULT_OP);

            StoredRun childOfB = manager.spawnChild(
                    sessionId, parentB.runId(), "child B task", null, null, false, null, DEFAULT_OP);

            assertThatThrownBy(() -> manager.waitChildren(
                    sessionId, parentA.runId(), List.of("missing-child"), true, 5, DEFAULT_OP))
                    .isInstanceOf(JaException.class)
                    .extracting(error -> ((JaException) error).errorCode())
                    .isEqualTo(JaErrorCode.INVALID_ARGUMENT);
            assertThatThrownBy(() -> manager.waitChildren(
                    sessionId, parentA.runId(), List.of(childOfB.runId()), true, 5, DEFAULT_OP))
                    .isInstanceOf(JaException.class)
                    .extracting(error -> ((JaException) error).errorCode())
                    .isEqualTo(JaErrorCode.INVALID_ARGUMENT);
        }
    }

    /** Verifies spawnChild inherits the parent profile when omitted and derives a meaningful title. */
    @Test
    void spawnChildInheritsParentProfileAndDerivesTaskTitle() throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("child ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession("inherit-profile", DEFAULT_OP).sessionId();
            StoredRun parent = manager.startOrEnqueueRun(
                    sessionId, "parent", List.of(),
                    DemoRuntimeManager.GENERAL_ASSISTANT_PROFILE_ID, null, "inherit-parent",
                    "start", null, null, null, false, DEFAULT_OP).run();
            awaitTerminal(manager, sessionId, parent.runId(), DEFAULT_OP);

            StoredRun child = manager.spawnChild(
                    sessionId, parent.runId(), "核查数据库连接池超时根因", null, null, false, null, DEFAULT_OP);
            assertThat(child.profile().profileId())
                    .isEqualTo(DemoRuntimeManager.GENERAL_ASSISTANT_PROFILE_ID);
            var projection = manager.childRunProjection(child);
            assertThat(projection.title()).contains("核查数据库连接池超时根因");
            assertThat(projection.title()).isNotEqualTo(child.profile().profileId());
        }
    }

    /** Verifies SEQUENTIAL toolExecutionMode is wired into every built RunProfile. */
    @Test
    void toolExecutionModeSequentialConfiguresBuiltProfiles() throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            RuntimeConfigUpdate sequential = new RuntimeConfigUpdate(
                    RuntimeConfig.DEMO_MODE,
                    "demo",
                    DemoSimulatedProvider.API,
                    "demo-1",
                    null,
                    ThinkingLevel.MEDIUM,
                    null,
                    ToolExecutionMode.SEQUENTIAL,
                    12,
                    null,
                    null);
            manager.updateConfig(sequential);
            for (RunProfile profile : manager.profiles()) {
                assertThat(profile.toolExecutionPolicy().mode()).isEqualTo(ToolExecutionMode.SEQUENTIAL);
                assertThat(profile.toolExecutionPolicy().maxConcurrent()).isEqualTo(1);
            }
        }
    }

    /** Verifies drillOutcomeUnknown=true is rejected when effective mode is LIVE. */
    @Test
    void drillOutcomeUnknownRejectedInLiveMode() throws Exception {
        TestProvider provider = new TestProvider(request -> new MockModelProvider().enqueueText("ok"));
        try (Harness harness = Harness.create(new InMemoryAgentStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager();
            manager.updateConfig(switchRouteUpdate());
            String sessionId = manager.createSession("live-drill", DEFAULT_OP).sessionId();
            assertThatThrownBy(() -> manager.startOrEnqueueRun(
                    sessionId, "订单退款分析", List.of(),
                    DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID, null, "live-drill-op",
                    "start", null, null, null, true, DEFAULT_OP))
                    .isInstanceOf(JaException.class)
                    .extracting(error -> ((JaException) error).errorCode())
                    .isEqualTo(JaErrorCode.INVALID_ARGUMENT);
        }
    }

    /** Creates an approval-gated tool so isolated tests do not rely on demo scenario scripts. */
    private static AgentTool refundTool(AtomicInteger executions) {
        return new AgentTool() {
            private final ToolDefinition definition = new ToolDefinition(
                    "refund_order",
                    "Refund one order after human approval",
                    JsonObject.builder()
                            .put("type", "object")
                            .put("properties", JsonObject.builder()
                                    .put("orderId", JsonObject.builder().put("type", "string").build())
                                    .put("amount", JsonObject.builder().put("type", "number").build())
                                    .put("reason", JsonObject.builder().put("type", "string").build())
                                    .build())
                            .build());

            @Override
            public ToolDefinition definition() {
                return definition;
            }

            @Override
            public ToolFlags flags() {
                return ToolFlags.builder().requiresApproval(true).concurrencySafe(false).build();
            }

            @Override
            public CompletionStage<ToolResult> execute(
                    ToolCallContext context,
                    JsonObject arguments,
                    CancellationToken cancellation,
                    ToolUpdateSink updates) {
                executions.incrementAndGet();
                return CompletableFuture.completedFuture(
                        ToolResult.text("Refunded " + arguments.getString("orderId")));
            }
        };
    }

    static SuspensionBatch awaitSuspension(
            DemoRuntimeManager manager, String sessionId, String runId, DemoOperatorContext operator)
            throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            Optional<SuspensionBatch> open = manager.openSuspension(sessionId, runId, operator);
            if (open.isPresent()) {
                return open.get();
            }
            Thread.sleep(15L);
        }
        throw new AssertionError("Suspension batch did not appear for run " + runId);
    }

    static SuspensionBatch awaitApprovalBatch(
            DemoRuntimeManager manager, String sessionId, String runId, DemoOperatorContext operator)
            throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            Optional<SuspensionBatch> open = manager.openSuspension(sessionId, runId, operator);
            if (open.isPresent()
                    && open.get().items().stream().anyMatch(item -> item.kind() == SuspensionKind.APPROVAL)) {
                return open.get();
            }
            Thread.sleep(20L);
        }
        throw new AssertionError("Approval suspension batch did not appear for run " + runId);
    }

    static StoredRun awaitState(
            DemoRuntimeManager manager,
            String sessionId,
            String runId,
            RunState target,
            DemoOperatorContext operator) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        RunState lastState = null;
        String lastError = null;
        while (System.nanoTime() < deadline) {
            StoredRun current = manager.requireRun(sessionId, runId, operator);
            lastState = current.state();
            lastError = current.errorCode() + ":" + current.errorMessage();
            if (current.state() == target) {
                return current;
            }
            Thread.sleep(20L);
        }
        throw new AssertionError("Run " + runId + " did not reach state " + target
                + " (lastState=" + lastState + ", lastError=" + lastError + ")");
    }

    static StoredRun awaitTerminal(
            DemoRuntimeManager manager, String sessionId, String runId, DemoOperatorContext operator)
            throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            StoredRun current = manager.requireRun(sessionId, runId, operator);
            if (current.state().isTerminal()) {
                return current;
            }
            Thread.sleep(20L);
        }
        throw new AssertionError("Run " + runId + " did not reach terminal state");
    }

    private static RuntimeConfigUpdate switchRouteUpdate() {
        return new RuntimeConfigUpdate(
                RuntimeConfig.LIVE_MODE,
                "magpie",
                "openai-completions",
                "auto/deepseek-v4.1-flash",
                "http://127.0.0.1:3425/v1",
                ThinkingLevel.HIGH,
                null,
                ToolExecutionMode.PARALLEL,
                12,
                null,
                null);
    }

    /** Codex P1-07: manual compaction holds GenerationReservation and blocks hot-swap until done. */
    @Test
    void manualCompactionHoldsGenerationReservationAndBlocksHotSwap() throws Exception {
        InMemoryAgentStore backing = new InMemoryAgentStore();
        AtomicBoolean blockRead = new AtomicBoolean(false);
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AgentStore gatedStore = blockingStoreCall(
                backing,
                "readActive",
                args -> true,
                blockRead,
                entered,
                release);
        try (Harness harness = Harness.create(gatedStore, new DemoSimulatedProvider(), List.of())) {
            DemoRuntimeManager manager = harness.manager();
            DemoOperatorContext operator = DemoOperatorContext.defaultOperator();
            String sessionId = manager.createSession("compact-vs-swap", operator).sessionId();
            blockRead.set(true);

            CompletableFuture<CompactionOutcome> compactFuture = CompletableFuture.supplyAsync(
                    () -> manager.compactSession(sessionId, CompactionRequest.manual(), operator));
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();

            try {
                // Hot-swap must reject with conflict while manual compaction holds the reservation.
                assertThatThrownBy(() -> manager.updateConfig(
                        new RuntimeConfigUpdate(
                                RuntimeConfig.DEMO_MODE, null, null, null, null,
                                ThinkingLevel.LOW, null, null, null, null, null)))
                        .isInstanceOf(SessionConflictException.class);
            } finally {
                release.countDown();
            }

            CompactionOutcome outcome = compactFuture.get(5, TimeUnit.SECONDS);
            assertThat(outcome).isNotNull();

            // After compaction finishes and releases its reservation, hot-swap succeeds cleanly.
            RuntimeConfig updated = manager.updateConfig(
                    new RuntimeConfigUpdate(
                            RuntimeConfig.DEMO_MODE, null, null, null, null,
                            ThinkingLevel.LOW, null, null, null, null, null));
            assertThat(updated.thinkingLevel()).isEqualTo(ThinkingLevel.LOW);
        }
    }

    /** Blocks one selected store method so hot-switch admission can be checked in flight. */
    private static AgentStore blockingStoreCall(
            AgentStore delegate,
            String methodName,
            Predicate<Object[]> argumentsMatch,
            AtomicBoolean enabled,
            CountDownLatch entered,
            CountDownLatch release) {
        return (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] {AgentStore.class},
                (proxy, method, args) -> {
                    if (enabled.get() && methodName.equals(method.getName()) && argumentsMatch.test(args)) {
                        entered.countDown();
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("Timed out waiting to release store." + methodName);
                        }
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
    }

    /** Replaces one looked-up run row in a test without mutating the durable store fixture. */
    private static AgentStore overridingRunStore(
            AgentStore delegate, AtomicReference<StoredRun> replacement) {
        return (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] {AgentStore.class},
                (proxy, method, args) -> {
                    StoredRun override = replacement.get();
                    if ("findRun".equals(method.getName())
                            && args != null
                            && args.length == 1
                            && args[0] instanceof RunKey runKey
                            && override != null
                            && override.key().equals(runKey)) {
                        return Optional.of(override);
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
    }

    /** Copies one durable fixture with a test-only run state and cancellation intent. */
    private static StoredRun copyRunWithState(
            StoredRun run, RunState state, CancellationIntent cancellation) {
        return new StoredRun(
                run.key(), state, run.phase(), run.revision(), run.fence(), run.firstEntryId(), run.finalEntryId(),
                run.profile(), run.accounting(), run.outputContractId(), run.outputContractFingerprint(),
                run.parentSessionId(), run.parentRunId(), run.subrunDepth(), run.errorCode(), run.errorMessage(),
                run.terminalResultJson(), run.createdAt(), run.updatedAt(), run.completedAt(), cancellation);
    }

    private static AgentStore blockingStartStore(
            AgentStore delegate, CountDownLatch entered, CountDownLatch release) {
        return (AgentStore) Proxy.newProxyInstance(
                AgentStore.class.getClassLoader(),
                new Class<?>[] {AgentStore.class},
                (proxy, method, args) -> {
                    if ("start".equals(method.getName())) {
                        entered.countDown();
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("Timed out waiting to release store.start()");
                        }
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
    }

    /** Routes demo-sim requests to isolated {@link MockModelProvider} scripts. */
    private static final class TestProvider implements ModelProvider {
        private final Function<CompletionRequest, MockModelProvider> factory;

        private TestProvider(Function<CompletionRequest, MockModelProvider> factory) {
            this.factory = Objects.requireNonNull(factory, "factory");
        }

        @Override
        public String api() {
            return DemoSimulatedProvider.API;
        }

        @Override
        public EventStream<AssistantMessageEvent, io.github.kongweiguang.ja.ai.model.AssistantMessage>
                stream(CompletionRequest request, CancellationToken cancellation, ModelEventSink sink) {
            MockModelProvider mock = factory.apply(request);
            CompletionRequest rewritten = CompletionRequest.Builder.from(request)
                    .model(ModelRef.mock("test-model"))
                    .build();
            return mock.stream(rewritten, cancellation, sink);
        }
    }

    /** Shared Ja 1.0 test harness reused by package-level acceptance tests. */
    static final class Harness implements AutoCloseable {
        private final HttpTransport transport;
        private final McpExtension mcpExtension;
        private final DemoRuntimeManager manager;

        private Harness(
                AgentStore store,
                ModelProvider provider,
                List<AgentTool> tools,
                DemoBackendTools backendTools,
                DemoRefundLedger refundLedger) {
            DemoProperties demoProperties = new DemoProperties();
            demoProperties.setMode(RuntimeConfig.DEMO_MODE);
            demoProperties.setReadLocalPiAuth(false);
            demoProperties.setConnectionTestTimeout(Duration.ofSeconds(5));
            DemoCredentialResolver credentials =
                    new DemoCredentialResolver(demoProperties, new MockEnvironment());
            InMemoryLiveEventChannel liveChannel = new InMemoryLiveEventChannel();
            EventDelivery delivery = new EventDelivery(
                    store, liveChannel, new AgentEventWireCodec(new JacksonJsonCodec()));
            AuditMiddleware auditMiddleware = new AuditMiddleware(new SimpleMeterRegistry());
            transport = new OkHttpTransport();
            mcpExtension = new McpExtension(List.of());
            ConfigurableApplicationContext applicationContext =
                    mock(ConfigurableApplicationContext.class);
            when(applicationContext.getBeanDefinitionNames()).thenReturn(new String[0]);
            AgentTool[] toolArray = tools.toArray(new AgentTool[0]);
            manager = new DemoRuntimeManager(
                    store,
                    liveChannel,
                    delivery,
                    transport,
                    RetryPolicy.none(),
                    providerOf(provider),
                    credentials,
                    new JaAgentProperties(),
                    demoProperties,
                    new JaToolBeanScanner(),
                    applicationContext,
                    providerOf(toolArray),
                    emptyProvider(),
                    emptyProvider(),
                    emptyProvider(),
                    emptyProvider(),
                    new SkillCatalog(),
                    mcpExtension,
                    backendTools,
                    refundLedger,
                    auditMiddleware,
                    emptyProvider(),
                    emptyProvider());
        }

        static Harness create(AgentStore store, ModelProvider provider, List<AgentTool> tools) {
            DemoRefundLedger ledger = new DemoRefundLedger();
            return new Harness(store, provider, tools, new DemoBackendTools(null, ledger), ledger);
        }

        static Harness create(
                AgentStore store,
                ModelProvider provider,
                List<AgentTool> tools,
                DemoBackendTools backendTools,
                DemoRefundLedger refundLedger) {
            return new Harness(store, provider, tools, backendTools, refundLedger);
        }

        DemoRuntimeManager manager() {
            return manager;
        }

        @Override
        public void close() throws IOException {
            manager.close();
            mcpExtension.close();
            ((OkHttpTransport) transport).close();
        }
    }

    @SafeVarargs
    private static <T> ObjectProvider<T> providerOf(T... beans) {
        @SuppressWarnings("unchecked")
        ObjectProvider<T> provider = mock(ObjectProvider.class);
        List<T> values = new ArrayList<>(Arrays.asList(beans));
        when(provider.orderedStream()).thenAnswer(invocation -> values.stream());
        return provider;
    }

    private static <T> ObjectProvider<T> emptyProvider() {
        return providerOf();
    }
}
