/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.domain.session.StoredRun;
import io.github.kongweiguang.ja.agent.domain.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.infrastructure.store.InMemorySessionStore;
import io.github.kongweiguang.ja.agent.infrastructure.tool.ReflectiveToolRegistrar;
import io.github.kongweiguang.ja.ai.domain.json.JsonNumber;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.json.JsonString;
import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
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
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/**
 * Real pre-approval guardrail rejection tests under Ja 1.0: invalid refund amounts must be denied
 * BEFORE any suspension batch opens, with zero ledger writes.
 *
 * @author kongweiguang
 */
class RefundAmountGuardrailTest {
    private static final DemoOperatorContext OPERATOR = DemoOperatorContext.defaultOperator();

    static Stream<Arguments> rejectedNumericAmounts() {
        return Stream.of(
                Arguments.of("12.345", new BigDecimal("12.345")),
                Arguments.of("12.340", new BigDecimal("12.340")),
                Arguments.of("128.000", new BigDecimal("128.000")),
                Arguments.of("0.010", new BigDecimal("0.010")));
    }

    /** Rejects over-precision numeric refund amounts before any approval suspension opens. */
    @ParameterizedTest(name = "amount={0} is rejected before approval with zero ledger writes")
    @MethodSource("rejectedNumericAmounts")
    void guardrailRejectsInvalidAmountBeforeApprovalBatch(String label, BigDecimal amount)
            throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(backendTools);
        ModelProvider provider = new StubRefundProvider(
                JsonObject.builder()
                        .put("orderId", "ORD-BAD-" + label)
                        .put("amount", JsonNumber.of(amount))
                        .put("reason", "test")
                        .build());

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                new InMemorySessionStore(), provider, tools, backendTools, ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, OPERATOR).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, "refund bad " + label, List.of(), "general-assistant", null,
                    "guardrail-" + label, "start", null, null, null, false, OPERATOR).run();

            DemoRuntimeManagerTest.awaitTerminal(manager, sessionId, run.runId(), OPERATOR);
            assertThat(manager.openSuspension(sessionId, run.runId(), OPERATOR)).isEmpty();
            assertThat(ledger.totalCount()).isZero();
        }
    }

    /** Rejects invalid string-encoded refund amounts before any approval suspension opens. */
    @Test
    void guardrailRejectsStringAmountWithRawScaleThree() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(backendTools);
        ModelProvider provider = new StubRefundProvider(
                JsonObject.builder()
                        .put("orderId", "ORD-BAD-STR")
                        .put("amount", new JsonString("128.000"))
                        .put("reason", "test")
                        .build());

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                new InMemorySessionStore(), provider, tools, backendTools, ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, OPERATOR).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, "refund string bad", List.of(), "general-assistant", null,
                    "guardrail-str", "start", null, null, null, false, OPERATOR).run();

            DemoRuntimeManagerTest.awaitTerminal(manager, sessionId, run.runId(), OPERATOR);
            assertThat(manager.openSuspension(sessionId, run.runId(), OPERATOR)).isEmpty();
            assertThat(ledger.totalCount()).isZero();
        }
    }

    /** Allows a valid 2-decimal amount (128.50) to open an approval suspension batch. */
    @Test
    void guardrailAllowsValidAmountAndOpensApprovalSuspension() throws Exception {
        DemoRefundLedger ledger = new DemoRefundLedger();
        DemoBackendTools backendTools = new DemoBackendTools(null, ledger);
        List<AgentTool> tools = new ReflectiveToolRegistrar().scan(backendTools);
        ModelProvider provider = new StubRefundProvider(
                JsonObject.builder()
                        .put("orderId", "ORD-GOOD-1")
                        .put("amount", JsonNumber.of(new BigDecimal("128.50")))
                        .put("reason", "valid refund")
                        .build());

        try (DemoRuntimeManagerTest.Harness harness = DemoRuntimeManagerTest.Harness.create(
                new InMemorySessionStore(), provider, tools, backendTools, ledger)) {
            DemoRuntimeManager manager = harness.manager();
            String sessionId = manager.createSession(null, OPERATOR).sessionId();
            StoredRun run = manager.startOrEnqueueRun(
                    sessionId, "refund valid", List.of(), "general-assistant", null,
                    "guardrail-good", "start", null, null, null, false, OPERATOR).run();

            SuspensionBatch batch = DemoRuntimeManagerTest.awaitApprovalBatch(
                    manager, sessionId, run.runId(), OPERATOR);
            assertThat(batch.items()).hasSize(1);
            assertThat(ledger.totalCount()).isZero();
        }
    }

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
                    .anyMatch(ToolResultMessage.class::isInstance);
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
