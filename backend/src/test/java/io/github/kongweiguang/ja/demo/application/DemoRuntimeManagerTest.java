/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalDecision;
import io.github.kongweiguang.ja.agent.domain.output.OutputStrategyMode;
import io.github.kongweiguang.ja.agent.domain.output.StructuredAgentRun;
import io.github.kongweiguang.ja.agent.domain.run.AgentResult;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.run.RunState;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.domain.session.SessionStore;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.domain.tool.ToolCallContext;
import io.github.kongweiguang.ja.agent.domain.tool.ToolFlags;
import io.github.kongweiguang.ja.agent.domain.tool.ToolResult;
import io.github.kongweiguang.ja.agent.domain.tool.ToolUpdateSink;
import io.github.kongweiguang.ja.agent.domain.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.ContentBlock;
import io.github.kongweiguang.ja.ai.domain.model.DocumentContent;
import io.github.kongweiguang.ja.ai.domain.model.Message;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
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
import io.github.kongweiguang.ja.ai.infrastructure.provider.MockModelProvider;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.domain.output.IncidentReport;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.mcp.application.McpExtension;
import io.github.kongweiguang.ja.skills.application.SkillCatalog;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaAgentProperties;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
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
 * Offline application-boundary tests for title ordering, HITL resume/abort, structured output,
 * attachment input, and live child-run registration.
 *
 * @author kongweiguang
 */
class DemoRuntimeManagerTest {

    /** Updates the default title before prompt start and resumes a suspended approval exactly once. */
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
                        "call-1", "refund_order", JsonObject.builder().put("orderId", "O-1001").build());
            }
            return mock;
        });
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of(refundTool))) {
            String sessionId = harness.manager.createSession(null).sessionId();
            String prompt = "演示一笔退款审批";
            AgentRun run = harness.manager.startRun(sessionId, prompt, "approval-op-1");

            assertThat(harness.manager.session(sessionId).snapshot().title()).isEqualTo(prompt);
            ApprovalBatchView batch = awaitApproval(harness.manager, sessionId);
            assertThat(batch.runId()).isEqualTo(run.runId());
            assertThat(batch.approvals()).hasSize(1);
            assertThat(harness.manager.runState(sessionId)).isEqualTo("WAITING_APPROVAL");
            assertThat(harness.manager.activeRunId(sessionId)).isNull();
            assertThat(harness.manager.suspendedRunId(sessionId)).isEqualTo(run.runId());
            assertThat(harness.manager.activeRunCount()).isZero();
            assertThat(harness.manager.waitingRunCount()).isEqualTo(1);
            assertThat(harness.manager.requireRun(run.runId()).state())
                    .isEqualTo(RunState.WAITING_APPROVAL);
            DemoOperatorContext operator = DemoOperatorContext.defaultOperator();
            assertThat(harness.manager.activeOperationKey(sessionId, operator))
                    .isEqualTo("approval-op-1");
            assertThat(harness.manager.findOperation(SessionKey.of(sessionId), "approval-op-1"))
                    .get()
                    .extracting(stored -> stored.runId())
                    .isEqualTo(run.runId());
            assertThat(harness.manager.streamEpoch(run.runId()))
                    .isEqualTo(harness.manager.streamEpoch(run.runId()))
                    .isNotBlank();

            assertThatThrownBy(() -> harness.manager.updateConfig(switchRouteUpdate()))
                    .isInstanceOf(SessionBusyException.class);

            String approvalId = batch.approvals().getFirst().request().approvalId();
            DemoRuntimeManager.ApprovalSubmissionOutcome outcome =
                    harness.manager.submitApprovalDecision(
                            sessionId,
                            approvalId,
                            batch.expectedSessionVersion(),
                            ApprovalDecision.APPROVE,
                            "confirmed",
                            "demo-user");
            assertThat(outcome.runId()).isEqualTo(run.runId());
            assertThat(outcome.batchId()).isEqualTo(batch.batchId());
            assertThat(outcome.remaining()).isZero();
            assertThat(outcome.resumed()).isTrue();
            assertThat(outcome.batchVersion()).isGreaterThan(batch.batchVersion());
            assertThat(outcome.state()).isNotEqualTo(RunState.WAITING_APPROVAL);
            assertThat(outcome.batch()).isNotNull();
            assertThat(outcome.batch().approvals().getFirst().status().name()).isEqualTo("APPROVED");

            AgentResult result = run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(result.state()).isEqualTo(RunState.COMPLETED);
            assertThat(executions).hasValue(1);
            assertThat(harness.manager.pendingApprovals(sessionId)).isEmpty();
            assertThat(harness.manager.suspendedRunId(sessionId)).isNull();
            assertThat(harness.manager.waitingRunCount()).isZero();
            assertThat(harness.manager.runState(sessionId)).isEqualTo("IDLE");
            assertThat(harness.manager.activeOperationKey(sessionId, operator)).isNull();
            assertThat(harness.manager.findOperation(SessionKey.of(sessionId), "approval-op-1"))
                    .isPresent();
        }
    }

    /** Verifies identical session ids and run ids cannot be accessed across operator partitions. */
    @Test
    void operatorPartitionIsolatesSessionsAndRuns() throws Exception {
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText("done"));
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
            DemoRuntimeManager manager = harness.manager;
            DemoOperatorContext alice = DemoOperatorContext.authenticated("alice");
            DemoOperatorContext bob = DemoOperatorContext.authenticated("bob");
            String aliceSession = manager.createSession("alice", alice).sessionId();
            String bobSession = manager.createSession("bob", bob).sessionId();

            assertThat(manager.listSessions(alice))
                    .extracting(snapshot -> snapshot.sessionId())
                    .containsExactly(aliceSession);
            assertThat(manager.listSessions(bob))
                    .extracting(snapshot -> snapshot.sessionId())
                    .containsExactly(bobSession);
            assertThatThrownBy(() -> manager.session(aliceSession, bob))
                    .isInstanceOf(DemoNotFoundException.class);

            AgentRun run = manager.startRun(
                    aliceSession, "hello", List.of(), "alice-op", null, null, alice);
            assertThatThrownBy(() -> manager.requireRun(run.runId(), bob))
                    .isInstanceOf(DemoNotFoundException.class);
            assertThat(manager.requireRun(run.runId(), alice)).isSameAs(run);
            assertThat(manager.findOperation(alice.sessionKey(aliceSession), "alice-op"))
                    .isPresent();
            assertThatThrownBy(() -> manager.findOperation(
                    bob.sessionKey(aliceSession), "alice-op"))
                    .isInstanceOf(DemoNotFoundException.class);
            run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
        }
    }

    /** Aborts a waiting approval batch durably without executing the frozen tool. */
    @Test
    void waitingApprovalAbortClosesBatchWithoutExecutingTool() throws Exception {
        AtomicInteger executions = new AtomicInteger();
        AgentTool refundTool = refundTool(executions);
        TestProvider provider = new TestProvider(request -> {
            MockModelProvider mock = new MockModelProvider();
            mock.enqueueToolCall(
                    "call-1", "refund_order", JsonObject.builder().put("orderId", "O-2002").build());
            return mock;
        });
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of(refundTool))) {
            String sessionId = harness.manager.createSession(null).sessionId();
            AgentRun run = harness.manager.startRun(sessionId, "取消等待中的审批", null);
            awaitApproval(harness.manager, sessionId);

            harness.manager.abort(run.runId(), "cancelled by test");
            AgentResult result = run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);

            assertThat(result.state()).isEqualTo(RunState.CANCELLED);
            assertThat(executions).hasValue(0);
            assertThat(harness.manager.pendingApprovals(sessionId)).isEmpty();
            assertThat(harness.manager.suspendedRunId(sessionId)).isNull();
            assertThat(harness.manager.waitingRunCount()).isZero();
        }
    }

    /** Restores a suspended run after restart and cancels the durable approval batch. */
    @Test
    void durableWaitingRunRemainsAbortableAfterRestart() throws Exception {
        AtomicInteger executions = new AtomicInteger();
        AgentTool refundTool = refundTool(executions);
        TestProvider provider = new TestProvider(request -> {
            MockModelProvider mock = new MockModelProvider();
            mock.enqueueToolCall(
                    "call-1", "refund_order", JsonObject.builder().put("orderId", "O-3003").build());
            return mock;
        });
        InMemorySessionStore store = new InMemorySessionStore();
        Harness first = Harness.create(store, provider, List.of(refundTool));
        String sessionId;
        String runId;
        try {
            sessionId = first.manager.createSession(null).sessionId();
            runId = first.manager.startRun(sessionId, "重启后取消审批", null).runId();
            awaitApproval(first.manager, sessionId);
        } finally {
            first.close();
        }

        try (Harness restarted = Harness.create(store, provider, List.of(refundTool))) {
            assertThat(restarted.manager.suspendedRunId(sessionId)).isEqualTo(runId);
            assertThat(restarted.manager.waitingRunCount()).isEqualTo(1);
            AgentRun restored = restarted.manager.requireRun(runId);
            assertThat(restored.state()).isEqualTo(RunState.WAITING_APPROVAL);

            restarted.manager.abort(runId, "cancel after restart");
            AgentResult result = restored.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(result.state()).isEqualTo(RunState.CANCELLED);
            assertThat(executions).hasValue(0);
            assertThat(restarted.manager.suspendedRunId(sessionId)).isNull();
        }
    }

    /** Produces a validated structured snapshot live and reconstructs it from durable history after restart. */
    @Test
    void structuredRunProducesSnapshotAndSurvivesRestart() throws Exception {
        String json = "{\"title\":\"Order outage\",\"severity\":\"high\","
                + "\"findings\":[\"timeouts\"],\"suggestions\":[\"rollback\"]}";
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText(json));
        InMemorySessionStore store = new InMemorySessionStore();
        String runId;
        String sessionId;
        String finalEntryId;
        try (Harness harness = Harness.create(store, provider, List.of())) {
            sessionId = harness.manager.createSession(null).sessionId();
            AgentRun run = harness.manager.startRun(
                    sessionId,
                    "生成事件分析报告",
                    List.of(),
                    "structured-op-1",
                    DemoOutputContracts.INCIDENT_REPORT_ID,
                    null);
            assertThat(run).isInstanceOf(StructuredAgentRun.class);
            AgentResult result = run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(result.state()).isEqualTo(RunState.COMPLETED);
            runId = run.runId();
            finalEntryId = store.findRun(SessionKey.of(sessionId), runId)
                    .orElseThrow().finalEntryId();
            assertThat(finalEntryId).isNotBlank();
            assertThat(harness.manager.structuredOutputs(sessionId)).containsKey(finalEntryId);
            assertThat(harness.manager.structuredOutputs(sessionId).get(finalEntryId).runId())
                    .isEqualTo(runId);

            DemoRuntimeManager.StructuredOutputSnapshot snapshot =
                    harness.manager.structuredOutput(runId).orElseThrow();
            assertThat(snapshot.runId()).isEqualTo(runId);
            assertThat(snapshot.finalEntryId()).isEqualTo(finalEntryId);
            assertThat(snapshot.contractId()).isEqualTo(DemoOutputContracts.INCIDENT_REPORT_ID);
            assertThat(snapshot.contractName())
                    .isEqualTo(DemoOutputContracts.INCIDENT_REPORT.name());
            assertThat(snapshot.valid()).isTrue();
            assertThat(snapshot.value()).isInstanceOf(IncidentReport.class);
            IncidentReport report = (IncidentReport) snapshot.value();
            assertThat(report.title()).isEqualTo("Order outage");
            assertThat(report.severity()).isEqualTo("high");
            assertThat(report.findings()).containsExactly("timeouts");
            assertThat(report.suggestions()).containsExactly("rollback");
            assertThat(snapshot.schema()).isInstanceOf(JsonObject.class);
            assertThat(snapshot.rawJson()).contains("Order outage");
            assertThat(snapshot.correctionAttempts()).isZero();
            assertThat(snapshot.strategyUsed()).isNotNull();
        }

        try (Harness restarted = Harness.create(store, provider, List.of())) {
            DemoRuntimeManager.StructuredOutputSnapshot snapshot =
                    restarted.manager.structuredOutput(runId).orElseThrow();
            assertThat(snapshot.finalEntryId()).isEqualTo(finalEntryId);
            assertThat(snapshot.valid()).isTrue();
            assertThat(snapshot.value()).isInstanceOf(IncidentReport.class);
            assertThat(((IncidentReport) snapshot.value()).title()).isEqualTo("Order outage");
            assertThat(snapshot.rawJson()).contains("Order outage");
            assertThat(restarted.manager.structuredOutputs(sessionId)).containsKey(finalEntryId);
            assertThat(restarted.manager.structuredOutputs(sessionId).get(finalEntryId).runId())
                    .isEqualTo(runId);
            assertThat(restarted.manager.requireRun(runId).state())
                    .isEqualTo(RunState.COMPLETED);
        }
    }

    /** Verifies multiple historical structured runs reconnect to distinct final entries after restart. */
    @Test
    void multipleStructuredRunsProjectByExactFinalEntryAfterRestart() throws Exception {
        String json = "{\"title\":\"Order outage\",\"severity\":\"high\","
                + "\"findings\":[\"timeouts\"],\"suggestions\":[\"rollback\"]}";
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText(json));
        InMemorySessionStore store = new InMemorySessionStore();
        String sessionId;
        List<String> runIds = new ArrayList<>();
        List<String> finalEntryIds = new ArrayList<>();
        try (Harness harness = Harness.create(store, provider, List.of())) {
            sessionId = harness.manager.createSession(null).sessionId();
            for (int index = 0; index < 2; index++) {
                AgentRun run = harness.manager.startRun(
                        sessionId,
                        "生成事件分析报告",
                        List.of(),
                        "structured-history-" + index,
                        DemoOutputContracts.INCIDENT_REPORT_ID,
                        null);
                assertThat(run.result().toCompletableFuture().get(5, TimeUnit.SECONDS).state())
                        .isEqualTo(RunState.COMPLETED);
                runIds.add(run.runId());
                finalEntryIds.add(store.findRun(SessionKey.of(sessionId), run.runId())
                        .orElseThrow().finalEntryId());
            }
            assertThat(harness.manager.structuredOutputs(sessionId))
                    .hasSize(2)
                    .containsKeys(finalEntryIds.get(0), finalEntryIds.get(1));
        }

        try (Harness restarted = Harness.create(store, provider, List.of())) {
            var projections = restarted.manager.structuredOutputs(sessionId);
            assertThat(projections).hasSize(2);
            for (int index = 0; index < 2; index++) {
                assertThat(projections.get(finalEntryIds.get(index)).runId())
                        .isEqualTo(runIds.get(index));
            }
        }
    }

    /** Verifies failed validation remains visible on its exact message with safe fallback metadata. */
    @Test
    void failedStructuredValidationProjectsInvalidOutputOnFinalEntry() throws Exception {
        TestProvider provider = new TestProvider(
                request -> new MockModelProvider().enqueueText("not-json"));
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
            String sessionId = harness.manager.createSession(null).sessionId();
            AgentRun run = harness.manager.startRun(
                    sessionId,
                    "生成事件分析报告",
                    List.of(),
                    "structured-invalid",
                    DemoOutputContracts.INCIDENT_REPORT_ID,
                    null);
            assertThat(run.result().toCompletableFuture().get(10, TimeUnit.SECONDS).state())
                    .isEqualTo(RunState.FAILED);

            DemoRuntimeManager.StructuredOutputSnapshot snapshot =
                    harness.manager.structuredOutput(run.runId()).orElseThrow();
            assertThat(snapshot.valid()).isFalse();
            assertThat(snapshot.strategyUsed()).isNotNull();
            assertThat(snapshot.correctionAttempts()).isEqualTo(2);
            String finalEntryId = harness.manager.sessionStore()
                    .findRun(SessionKey.of(sessionId), run.runId())
                    .orElseThrow().finalEntryId();
            if (finalEntryId != null) {
                assertThat(harness.manager.structuredOutputs(sessionId)).containsKey(finalEntryId);
                assertThat(harness.manager.structuredOutputs(sessionId).get(finalEntryId).valid())
                        .isFalse();
            } else {
                // Invalid structured candidates are intentionally unpersisted by the framework.
                assertThat(harness.manager.structuredOutputs(sessionId)).isEmpty();
            }
        }
    }

    /** Accepts attachment-only input, derives a title, and sends the document block to the model. */
    @Test
    void attachmentOnlyRunUsesFileNameTitleAndSendsDocumentContent() throws Exception {
        AtomicReference<CompletionRequest> captured = new AtomicReference<>();
        TestProvider provider = new TestProvider(request -> {
            captured.set(request);
            return new MockModelProvider().enqueueText("attachment received");
        });
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
            String sessionId = harness.manager.createSession(null).sessionId();
            String base64 = Base64.getEncoder().encodeToString("hello".getBytes(StandardCharsets.UTF_8));
            DocumentContent document = new DocumentContent(base64, "text/plain", "note.txt");
            AgentRun run = harness.manager.startRun(
                    sessionId, null, List.of(document), null, null, null);

            assertThat(harness.manager.session(sessionId).snapshot().title()).isEqualTo("note.txt");
            AgentResult result = run.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(result.state()).isEqualTo(RunState.COMPLETED);
            CompletionRequest request = captured.get();
            assertThat(request).isNotNull();
            UserMessage userMessage = request.messages().stream()
                    .filter(UserMessage.class::isInstance)
                    .map(UserMessage.class::cast)
                    .findFirst()
                    .orElseThrow();
            assertThat(userMessage.content())
                    .anySatisfy(block -> assertThat(block).isInstanceOf(DocumentContent.class));
            assertThat(userMessage.content()).noneMatch(block ->
                    block instanceof DocumentContent documentBlock
                            && !"note.txt".equals(documentBlock.fileName()));
        }
    }

    /** Spawns a child run that is live in the registry and later listed with its summary. */
    @Test
    void childRunIsRegisteredLiveAndListedForParentAndSession() throws Exception {
        TestProvider provider = new TestProvider(request -> {
            String text = latestUserText(request.messages());
            if (text.contains("child")) {
                return new MockModelProvider()
                        .enqueueDelay(Duration.ofMillis(150))
                        .enqueueText("child summary");
            }
            return new MockModelProvider().enqueueText("parent done");
        });
        try (Harness harness = Harness.create(new InMemorySessionStore(), provider, List.of())) {
            String sessionId = harness.manager.createSession(null).sessionId();
            AgentRun parentRun = harness.manager.startRun(sessionId, "parent task", "parent-op");
            assertThat(parentRun.result().toCompletableFuture().get(5, TimeUnit.SECONDS).state())
                    .isEqualTo(RunState.COMPLETED);

            DemoRuntimeManager.ChildRunViewData spawned = harness.manager.spawnChild(
                    sessionId, parentRun.runId(), "child task", "background context", false);

            assertThat(spawned.childSessionId()).isNotBlank().isNotEqualTo(sessionId);
            assertThat(spawned.childRunId()).isNotBlank();
            assertThat(spawned.parentSessionId()).isEqualTo(sessionId);
            assertThat(spawned.parentRunId()).isEqualTo(parentRun.runId());
            assertThat(spawned.title()).contains("child task");
            assertThat(harness.manager.requireRun(spawned.childRunId())).isNotNull();

            AgentResult childResult = harness.manager.requireRun(spawned.childRunId()).result()
                    .toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(childResult.state()).isEqualTo(RunState.COMPLETED);

            List<DemoRuntimeManager.ChildRunViewData> children =
                    harness.manager.listChildren(sessionId, parentRun.runId());
            assertThat(children).hasSize(1);
            DemoRuntimeManager.ChildRunViewData child = children.getFirst();
            assertThat(child.childSessionId()).isEqualTo(spawned.childSessionId());
            assertThat(child.childRunId()).isEqualTo(spawned.childRunId());
            assertThat(child.state()).isEqualTo("COMPLETED");
            assertThat(child.turns()).isPositive();
            assertThat(child.summary()).contains("child summary");
            assertThat(child.durationMillis()).isNotNegative();
            assertThat(child.createdAt()).isNotNull();

            List<DemoRuntimeManager.ChildRunViewData> sessionChildren =
                    harness.manager.listSessionChildren(sessionId);
            assertThat(sessionChildren).extracting(DemoRuntimeManager.ChildRunViewData::childRunId)
                    .containsExactly(spawned.childRunId());
        }
    }

    /** Creates an approval-gated tool so tests do not depend on demo scenario tools. */
    private static AgentTool refundTool(AtomicInteger executions) {
        return new AgentTool() {
            private final ToolDefinition definition = new ToolDefinition(
                    "refund_order",
                    "Refund one order after human approval",
                    JsonObject.builder()
                            .put("type", "object")
                            .put("properties", JsonObject.builder()
                                    .put("orderId", JsonObject.builder()
                                            .put("type", "string")
                                            .build())
                                    .build())
                            .build());

            @Override
            public ToolDefinition definition() {
                return definition;
            }

            @Override
            public ToolFlags flags() {
                return ToolFlags.builder()
                        .requiresApproval(true)
                        .concurrencySafe(false)
                        .build();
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

    /** Waits for the session's approval batch to appear with a bounded test timeout. */
    private static ApprovalBatchView awaitApproval(
            DemoRuntimeManager manager, String sessionId) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            Optional<ApprovalBatchView> batch = manager.pendingApprovals(sessionId);
            if (batch.isPresent()) {
                return batch.get();
            }
            Thread.sleep(10);
        }
        throw new AssertionError("Approval batch did not appear for session " + sessionId);
    }

    /** Returns a valid live configuration update rejected while runs stay open. */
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

    /** Returns the concatenated text of the newest user message in a request. */
    private static String latestUserText(List<Message> messages) {
        for (int index = messages.size() - 1; index >= 0; index--) {
            if (messages.get(index) instanceof UserMessage user) {
                StringBuilder text = new StringBuilder();
                for (ContentBlock block : user.content()) {
                    if (block instanceof TextContent textBlock) {
                        text.append(textBlock.text());
                    }
                }
                return text.toString();
            }
        }
        return "";
    }

    /** Creates a provider resolved on the demo-sim route while delegating deterministic scripts to Mock. */
    private static final class TestProvider implements ModelProvider {
        private final Function<CompletionRequest, MockModelProvider> factory;

        /** Captures the per-request script factory. */
        private TestProvider(Function<CompletionRequest, MockModelProvider> factory) {
            this.factory = Objects.requireNonNull(factory, "factory");
        }

        /** Claims the demo route used by Demo RuntimeManager in tests. */
        @Override
        public String api() {
            return DemoSimulatedProvider.API;
        }

        /** Rewrites only the mock protocol model so MockModelProvider handles each isolated request. */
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

    /** Test harness composing the real manager with deterministic in-memory dependencies. */
    static final class Harness implements AutoCloseable {
        private final HttpTransport transport;
        private final McpExtension mcpExtension;
        private final DemoRuntimeManager manager;

        /** Builds one manager generation around the supplied store, provider, and test tools. */
        private Harness(
                SessionStore sessionStore,
                ModelProvider provider,
                List<AgentTool> tools) {
            DemoProperties demoProperties = new DemoProperties();
            demoProperties.setMode(RuntimeConfig.DEMO_MODE);
            demoProperties.setReadLocalPiAuth(false);
            demoProperties.setConnectionTestTimeout(Duration.ofSeconds(5));
            DemoCredentialResolver credentials =
                    new DemoCredentialResolver(demoProperties, new MockEnvironment());
            transport = new OkHttpTransport();
            mcpExtension = new McpExtension(List.of());
            ConfigurableApplicationContext applicationContext =
                    mock(ConfigurableApplicationContext.class);
            when(applicationContext.getBeanDefinitionNames()).thenReturn(new String[0]);
            AgentTool[] toolArray = tools.toArray(new AgentTool[0]);
            manager = new DemoRuntimeManager(
                    sessionStore,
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
                    mcpExtension);
        }

        /** Creates a harness around a fresh in-memory store. */
        static Harness create(
                SessionStore store, ModelProvider provider, List<AgentTool> tools) {
            return new Harness(store, provider, tools);
        }

        /** Returns the real manager for package-level acceptance matrix tests. */
        DemoRuntimeManager manager() {
            return manager;
        }

        /** Closes owned runtime, MCP, and HTTP resources. */
        @Override
        public void close() throws IOException {
            manager.close();
            mcpExtension.close();
            ((OkHttpTransport) transport).close();
        }
    }

    /** Creates a Mockito-backed ordered provider for deterministic test beans. */
    @SafeVarargs
    private static <T> ObjectProvider<T> providerOf(T... beans) {
        @SuppressWarnings("unchecked")
        ObjectProvider<T> provider = mock(ObjectProvider.class);
        List<T> values = new ArrayList<>(Arrays.asList(beans));
        when(provider.orderedStream()).thenAnswer(invocation -> values.stream());
        return provider;
    }

    /** Creates an empty ordered provider. */
    private static <T> ObjectProvider<T> emptyProvider() {
        return providerOf();
    }
}
