/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView;
import io.github.kongweiguang.ja.agent.domain.run.AgentResult;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.agent.infrastructure.tool.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.ai.domain.json.JsonNumber;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.json.JsonString;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.domain.stream.CancellationToken;
import io.github.kongweiguang.ja.ai.domain.stream.EventStream;
import io.github.kongweiguang.ja.ai.infrastructure.provider.MockModelProvider;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import java.math.BigDecimal;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/**
 * Real pre-approval guardrail rejection tests: invalid refund amounts must be rejected by {@code
 * RefundAmountGuardrail} BEFORE any approval batch is created, with zero ledger rows and the
 * denial visible in the run's tool-result output.
 *
 * @author kongweiguang
 */
class RefundAmountGuardrailTest {

    /** Supplies all four rejected raw-scale amounts as JSON numbers. */
    static Stream<Arguments> rejectedNumericAmounts() {
        return Stream.of(
                Arguments.of("12.345", new BigDecimal("12.345")),
                Arguments.of("12.340", new BigDecimal("12.340")),
                Arguments.of("128.000", new BigDecimal("128.000")),
                Arguments.of("0.010", new BigDecimal("0.010")));
    }

    /**
     * Fix #7: drives a real provider-driven run for EACH rejected amount through the real
     * {@link DemoRuntimeManager} / {@link AgentSession} path and asserts: zero open approval
     * batches, zero ledger rows, and the tool-result output actually reflects the guardrail
     * denial (isError=true with the scale-violation message).
     */
    @ParameterizedTest(name = "amount={0} is rejected before approval with zero ledger writes")
    @MethodSource("rejectedNumericAmounts")
    void guardrailRejectsInvalidAmountBeforeApprovalBatch(String label, BigDecimal amount)
            throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(
                new DemoBackendTools(null, ledger));

        ModelProvider provider = new StubRefundProvider(
                JsonObject.builder()
                        .put("orderId", "ORD-BAD-" + label)
                        .put("amount", JsonNumber.of(amount))
                        .put("reason", "test")
                        .build());

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                new InMemorySessionStore(), provider, tools)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, "refund with bad amount " + label, "guardrail-" + label);

            AgentResult result = run.result().toCompletableFuture().get(10, TimeUnit.SECONDS);

            // Zero open approval batches created.
            assertThat(manager.pendingApprovals(sessionId)).isEmpty();
            // Zero rows written to the ledger.
            assertThat(ledger.totalCount()).isZero();
            // The run output actually reflects the guardrail denial: an error tool-result
            // message whose text contains the scale-violation reason.
            List<ToolResultMessage> toolResults = result.newMessages().stream()
                    .filter(ToolResultMessage.class::isInstance)
                    .map(ToolResultMessage.class::cast)
                    .toList();
            assertThat(toolResults).isNotEmpty();
            assertThat(toolResults).anySatisfy(toolResult -> {
                assertThat(toolResult.isError()).isTrue();
                assertThat(toolResult.toolName()).isEqualTo("refund_order");
                String text = toolResult.content().stream()
                        .filter(TextContent.class::isInstance)
                        .map(TextContent.class::cast)
                        .map(TextContent::text)
                        .reduce("", String::concat);
                assertThat(text).contains("2 decimal places");
            });
        }
    }

    /**
     * Fix #7: a rejected amount supplied as a JSON STRING (for example "128.000") is also
     * denied before approval with zero ledger writes and a visible error tool-result. The
     * string value is rejected at schema validation (the tool schema declares amount as a
     * number), which still prevents any approval batch or ledger write.
     */
    @Test
    void guardrailRejectsStringAmountWithRawScaleThree() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(
                new DemoBackendTools(null, ledger));

        ModelProvider provider = new StubRefundProvider(
                JsonObject.builder()
                        .put("orderId", "ORD-BAD-STR")
                        .put("amount", new JsonString("128.000"))
                        .put("reason", "test")
                        .build());

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                new InMemorySessionStore(), provider, tools)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, "refund with string amount", "guardrail-str");

            AgentResult result = run.result().toCompletableFuture().get(10, TimeUnit.SECONDS);

            assertThat(manager.pendingApprovals(sessionId)).isEmpty();
            assertThat(ledger.totalCount()).isZero();
            List<ToolResultMessage> toolResults = result.newMessages().stream()
                    .filter(ToolResultMessage.class::isInstance)
                    .map(ToolResultMessage.class::cast)
                    .toList();
            assertThat(toolResults).isNotEmpty();
            assertThat(toolResults).anySatisfy(toolResult -> {
                assertThat(toolResult.isError()).isTrue();
                assertThat(toolResult.toolName()).isEqualTo("refund_order");
            });
        }
    }

    /**
     * Verifies a VALID amount (128.50) passes the guardrail and creates an approval batch,
     * proving the guardrail is not over-rejecting.
     */
    @Test
    void guardrailAllowsValidAmountAndCreatesApprovalBatch() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(
                new DemoBackendTools(null, ledger));

        ModelProvider provider = new StubRefundProvider(
                JsonObject.builder()
                        .put("orderId", "ORD-GOOD-1")
                        .put("amount", JsonNumber.of(new BigDecimal("128.50")))
                        .put("reason", "valid refund")
                        .build());

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                new InMemorySessionStore(), provider, tools)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null).sessionId();
            AgentRun run = manager.startRun(sessionId, "refund with valid amount", "guardrail-4");

            Optional<ApprovalBatchView> batch = awaitApproval(manager, sessionId);
            assertThat(batch).isPresent();
            assertThat(ledger.totalCount()).isZero();
        }
    }

    /** Waits for the session's approval batch to appear with a bounded test timeout. */
    private static Optional<ApprovalBatchView> awaitApproval(
            DemoRuntimeManager manager, String sessionId) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            Optional<ApprovalBatchView> batch = manager.pendingApprovals(sessionId);
            if (batch.isPresent()) {
                return batch;
            }
            Thread.sleep(10);
        }
        return Optional.empty();
    }

    /**
     * Stub provider that emits a single refund_order tool call with the supplied arguments,
     * then completes on the next turn.
     */
    private static final class StubRefundProvider implements ModelProvider {
        private final JsonObject refundArgs;

        private StubRefundProvider(JsonObject refundArgs) {
            this.refundArgs = refundArgs;
        }

        @Override
        public String api() {
            return DemoSimulatedProvider.API;
        }

        @Override
        public EventStream<AssistantMessageEvent, io.github.kongweiguang.ja.ai.domain.model.AssistantMessage>
                stream(CompletionRequest request, CancellationToken cancellation) {
            MockModelProvider mock = new MockModelProvider();
            boolean afterToolResult = request.messages().stream()
                    .anyMatch(io.github.kongweiguang.ja.ai.domain.model.ToolResultMessage.class::isInstance);
            if (afterToolResult) {
                mock.enqueueText("done");
            } else {
                mock.enqueueToolCall("call-refund", "refund_order", refundArgs);
            }
            CompletionRequest rewritten = CompletionRequest.Builder.from(request)
                    .model(ModelRef.mock("test-model"))
                    .build();
            return mock.stream(rewritten, cancellation);
        }
    }
}
