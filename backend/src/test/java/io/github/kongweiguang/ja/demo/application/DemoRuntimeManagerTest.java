/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.agent.application.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.application.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.domain.intent.OutcomeDisposition;
import io.github.kongweiguang.ja.agent.domain.run.RunKey;
import io.github.kongweiguang.ja.agent.domain.run.RunState;
import io.github.kongweiguang.ja.agent.domain.session.AgentStore;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.domain.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.domain.session.StoredRun;
import io.github.kongweiguang.ja.agent.domain.session.SuspensionSubmitResult;
import io.github.kongweiguang.ja.agent.domain.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.domain.suspension.SuspensionKind;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.domain.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.domain.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.agent.domain.tool.ToolFlags;
import io.github.kongweiguang.ja.agent.domain.tool.ToolResult;
import io.github.kongweiguang.ja.agent.domain.tool.ToolUpdateSink;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.agent.infrastructure.tool.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.agent.infrastructure.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.ai.domain.error.JaErrorCode;
import io.github.kongweiguang.ja.ai.domain.error.JaException;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.DocumentContent;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.domain.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.domain.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.ai.domain.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.domain.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationToken;
import io.github.kongweiguang.ja.ai.domain.stream.EventStream;
import io.github.kongweiguang.ja.ai.infrastructure.http.OkHttpTransport;
import io.github.kongweiguang.ja.ai.infrastructure.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.infrastructure.provider.MockModelProvider;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.mcp.application.McpExtension;
import io.github.kongweiguang.ja.skills.application.SkillCatalog;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaAgentProperties;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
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
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
            var profiles = harness.manager().profiles();
            assertThat(profiles).extracting(profile -> profile.id())
                    .containsExactly("order-assistant", "risk-reviewer", "general-assistant");
            assertThat(profiles.get(0).defaultOutputContractId())
                    .isEqualTo(DemoOutputContracts.ORDER_ANALYSIS_ID);
            assertThat(profiles.get(1).allowedTools())
                    .containsExactlyInAnyOrder("query_order", "check_inventory", "calculate");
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
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of(refundTool))) {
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
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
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
                new InMemorySessionStore(), new DemoSimulatedProvider(), tools, backendTools, ledger)) {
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
                    Map.of("refundReason", "商品破损", "refundMethod", "ORIGINAL_PAYMENT"),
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
        }
    }

    /** Produces a validated structured output snapshot and survives store-backed reconstruction. */
    @Test
    void structuredRunProducesDurableOutputSnapshot() throws Exception {
        String json = "{\"title\":\"Order outage\",\"severity\":\"high\","
                + "\"findings\":[\"timeouts\"],\"suggestions\":[\"rollback\"]}";
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText(json));
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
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
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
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
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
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

            StoredRun slowChild = manager.spawnChild(
                    sessionId, parent.runId(), "slow-child task",
                    DemoRuntimeManager.RISK_REVIEWER_PROFILE_ID, "background", false, null, DEFAULT_OP);
            var cancelled = manager.cancelChild(
                    sessionId, parent.runId(), slowChild.runId(), "operator stop", DEFAULT_OP);
            assertThat(cancelled.cancelled()).isTrue();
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
        public EventStream<AssistantMessageEvent, io.github.kongweiguang.ja.ai.domain.model.AssistantMessage>
                stream(CompletionRequest request, CancellationToken cancellation) {
            MockModelProvider mock = factory.apply(request);
            CompletionRequest rewritten = CompletionRequest.Builder.from(request)
                    .model(ModelRef.mock("test-model"))
                    .build();
            return mock.stream(rewritten, cancellation);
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
                    null,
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
                    auditMiddleware);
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
