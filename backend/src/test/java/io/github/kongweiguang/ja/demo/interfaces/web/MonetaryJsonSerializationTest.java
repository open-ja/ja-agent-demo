/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.execution.ExecutionPhase;
import io.github.kongweiguang.ja.agent.governance.LoopGuardPolicy;
import io.github.kongweiguang.ja.agent.governance.RunAccounting;
import io.github.kongweiguang.ja.agent.governance.RunBudget;
import io.github.kongweiguang.ja.agent.profile.RunProfile;
import io.github.kongweiguang.ja.agent.profile.RunProfileSnapshot;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.session.EntryType;
import io.github.kongweiguang.ja.agent.session.SessionEntry;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.subrun.SubRunPolicy;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionPolicy;
import io.github.kongweiguang.ja.ai.json.JsonArray;
import io.github.kongweiguang.ja.ai.json.JsonNumber;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.PromptCachePolicy;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.domain.output.OrderAnalysis;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCallView;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * End-to-end monetary JSON serialization tests: {@link BigDecimal} fields must cross the API
 * boundary as plain decimal strings, never as JSON numbers that JavaScript would round.
 *
 * @author kongweiguang
 */
class MonetaryJsonSerializationTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String HIGH_PRECISION = "9007199254740993.01";

    /** Serializes {@link OrderAnalysis#amount()} as a quoted plain decimal string. */
    @Test
    void orderAnalysisAmountSerializesAsPlainString() throws Exception {
        OrderAnalysis analysis = new OrderAnalysis(
                "ORD-LARGE",
                "REVIEW",
                new BigDecimal(HIGH_PRECISION),
                List.of("large amount precision"));

        String json = MAPPER.writeValueAsString(analysis);
        JsonNode node = MAPPER.readTree(json);

        assertThat(node.get("amount").isTextual()).isTrue();
        assertThat(node.get("amount").asText()).isEqualTo(HIGH_PRECISION);
        assertThat(json).contains("\"amount\":\"" + HIGH_PRECISION + "\"");
        assertThat(json).doesNotContain("\"amount\":" + HIGH_PRECISION);
    }

    /** Verifies deserialization accepts both JSON numbers and JSON strings from models. */
    @Test
    void orderAnalysisAmountDeserializesFromNumberAndString() throws Exception {
        String fromNumber = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":128.50,\"risks\":[]}";
        assertThat(MAPPER.readValue(fromNumber, OrderAnalysis.class).amount())
                .isEqualByComparingTo("128.50");

        String fromString = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":\"128.50\",\"risks\":[]}";
        assertThat(MAPPER.readValue(fromString, OrderAnalysis.class).amount())
                .isEqualByComparingTo("128.50");

        String fromLarge = "{\"orderId\":\"ORD-1\",\"status\":\"OK\",\"amount\":\""
                + HIGH_PRECISION + "\",\"risks\":[]}";
        OrderAnalysis largeResult = MAPPER.readValue(fromLarge, OrderAnalysis.class);
        assertThat(largeResult.amount().toPlainString()).isEqualTo(HIGH_PRECISION);
    }

    /** Verifies {@link DemoViewMapper#structuredOutput(StoredRun)} converts nested decimals to strings. */
    @Test
    void viewMapperStructuredOutputFromStoredRunSerializesBigDecimalAsString() throws Exception {
        JsonObject terminalJson = JsonObject.builder()
                .put("orderId", "ORD-1")
                .put("amount", JsonNumber.of(new BigDecimal(HIGH_PRECISION)))
                .put("nested", JsonObject.builder()
                        .put("deep", JsonNumber.of(new BigDecimal("0.10")))
                        .build())
                .build();
        StructuredOutputView view = DemoViewMapper.structuredOutput(storedRun(terminalJson));

        String json = MAPPER.writeValueAsString(view);
        JsonNode valueNode = MAPPER.readTree(json).get("value");

        assertThat(valueNode.get("amount").isTextual()).isTrue();
        assertThat(valueNode.get("amount").asText()).isEqualTo(HIGH_PRECISION);
        assertThat(valueNode.get("nested").get("deep").isTextual()).isTrue();
        assertThat(valueNode.get("nested").get("deep").asText()).isEqualTo("0.10");
        assertThat(json).contains("\"amount\":\"" + HIGH_PRECISION + "\"");
        assertThat(json).doesNotContain("\"amount\":" + HIGH_PRECISION);
    }

    /** Verifies persisted tool-call arguments project high-precision decimals as strings. */
    @Test
    void viewMapperPersistedToolCallArgumentsSerializeBigDecimalAsString() throws Exception {
        JsonObject arguments = JsonObject.builder()
                .put("orderId", "ORD-1")
                .put("amount", JsonNumber.of(new BigDecimal(HIGH_PRECISION)))
                .put("reason", "test")
                .build();
        JsonObject toolCallBlock = JsonObject.builder()
                .put("type", "tool-call")
                .put("id", "call-1")
                .put("name", "refund_order")
                .put("arguments", arguments)
                .build();
        JsonObject payload = JsonObject.builder()
                .put("type", "assistant")
                .put("content", JsonArray.of(toolCallBlock))
                .build();
        SessionEntry entry = new SessionEntry(
                "entry-1",
                "session-1",
                null,
                1L,
                EntryType.MESSAGE,
                payload,
                Instant.parse("2026-12-22T08:00:00Z"));

        MessageView view = DemoViewMapper.message(entry, "session-1", Map.of());
        ToolCallView toolCall = view.toolCalls().getFirst();
        String json = MAPPER.writeValueAsString(toolCall);
        JsonNode argsNode = MAPPER.readTree(json).get("arguments");

        assertThat(argsNode.get("amount").isTextual()).isTrue();
        assertThat(argsNode.get("amount").asText()).isEqualTo(HIGH_PRECISION);
    }

    /** Verifies scientific notation never appears in serialized monetary JSON. */
    @Test
    void scientificNotationNeverOccurs() throws Exception {
        OrderAnalysis small = new OrderAnalysis(
                "ORD-S", "OK", new BigDecimal("0.00000001"), List.of());
        String smallJson = MAPPER.writeValueAsString(small);
        assertThat(smallJson).doesNotContain("E-", "e-");
        assertThat(MAPPER.readTree(smallJson).get("amount").asText()).isEqualTo("0.00000001");

        OrderAnalysis large = new OrderAnalysis(
                "ORD-L", "OK", new BigDecimal("1E+10"), List.of());
        String largeJson = MAPPER.writeValueAsString(large);
        assertThat(largeJson).doesNotContain("E+");
        assertThat(MAPPER.readTree(largeJson).get("amount").asText()).isEqualTo("10000000000");
    }

    private static StoredRun storedRun(JsonObject terminalJson) {
        Instant now = Instant.parse("2026-12-22T08:00:00Z");
        SessionKey sessionKey = SessionKey.of("session-1");
        RunProfileSnapshot profile = RunProfileSnapshot.fromProfile(
                RunProfile.builder("order-assistant", ModelRef.mock("demo-model"))
                        .allowedTools(Set.of("refund_order"))
                        .mcpServerIds(Set.of())
                        .defaultBudget(RunBudget.unlimited())
                        .toolExecutionPolicy(ToolExecutionPolicy.defaults())
                        .loopGuardPolicy(LoopGuardPolicy.defaults())
                        .cachePolicy(PromptCachePolicy.off())
                        .thinkingLevel(ThinkingLevel.MEDIUM)
                        .subRunPolicy(SubRunPolicy.disabled())
                        .defaultOutputContractId(DemoOutputContracts.ORDER_ANALYSIS_ID)
                        .build(),
                "v1",
                "fp-1",
                sessionKey);
        return new StoredRun(
                RunKey.of(sessionKey, "run-1"),
                RunState.COMPLETED,
                ExecutionPhase.FINALIZE_RUN,
                1L,
                null,
                "entry-1",
                "entry-final",
                profile,
                RunAccounting.ZERO,
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                "fp-contract",
                null,
                null,
                0,
                null,
                null,
                terminalJson,
                now,
                now,
                now,
                null);
    }
}
