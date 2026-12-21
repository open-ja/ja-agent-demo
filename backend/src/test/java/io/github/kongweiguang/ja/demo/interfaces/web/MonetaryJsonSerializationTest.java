/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.domain.session.EntryType;
import io.github.kongweiguang.ja.agent.domain.session.SessionEntry;
import io.github.kongweiguang.ja.ai.domain.json.JsonNumber;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.demo.domain.output.OrderAnalysis;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCallView;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * End-to-end monetary JSON serialization tests: BigDecimal fields must cross the API boundary as
 * plain decimal strings, never as JSON numbers that JavaScript would round.
 *
 * @author kongweiguang
 */
class MonetaryJsonSerializationTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String HIGH_PRECISION = "9007199254740993.01";

    /**
     * Serializes an OrderAnalysis with amount = 9007199254740993.01 through the real Jackson
     * ObjectMapper and asserts the JSON field is a STRING, not a JSON number.
     */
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
        // The raw JSON must contain the quoted string, not a bare number.
        assertThat(json).contains("\"amount\":\"" + HIGH_PRECISION + "\"");
        assertThat(json).doesNotContain("\"amount\":" + HIGH_PRECISION);
    }

    /** Verifies deserialization accepts BOTH JSON numbers and JSON strings from LLMs. */
    @Test
    void orderAnalysisAmountDeserializesFromNumberAndString() throws Exception {
        String fromNumber = "{\"orderId\":\"ORD-1\",\"status\":\"OK\","
                + "\"amount\":128.50,\"risks\":[]}";
        OrderAnalysis numberResult = MAPPER.readValue(fromNumber, OrderAnalysis.class);
        assertThat(numberResult.amount()).isEqualByComparingTo("128.50");

        String fromString = "{\"orderId\":\"ORD-1\",\"status\":\"OK\","
                + "\"amount\":\"128.50\",\"risks\":[]}";
        OrderAnalysis stringResult = MAPPER.readValue(fromString, OrderAnalysis.class);
        assertThat(stringResult.amount()).isEqualByComparingTo("128.50");

        String fromLargeString = "{\"orderId\":\"ORD-1\",\"status\":\"OK\","
                + "\"amount\":\"" + HIGH_PRECISION + "\",\"risks\":[]}";
        OrderAnalysis largeResult = MAPPER.readValue(fromLargeString, OrderAnalysis.class);
        assertThat(largeResult.amount()).isEqualByComparingTo(HIGH_PRECISION);
        assertThat(largeResult.amount().toPlainString()).isEqualTo(HIGH_PRECISION);
    }

    /**
     * Fix #7: invokes the REAL {@link DemoViewMapper#structuredOutput} with a raw {@link Map}
     * containing a nested high-precision {@link BigDecimal}, serializes the returned
     * {@link StructuredOutputView} DTO with Jackson, and asserts the nested monetary field is a
     * JSON string.
     */
    @Test
    void viewMapperStructuredOutputFromRawMapSerializesBigDecimalAsString() throws Exception {
        Map<String, Object> rawValue = new LinkedHashMap<>();
        rawValue.put("orderId", "ORD-1");
        rawValue.put("amount", new BigDecimal(HIGH_PRECISION));
        rawValue.put("nested", Map.of("deep", new BigDecimal("0.10")));

        StructuredOutputView view = DemoViewMapper.structuredOutput(
                "run-1",
                "entry-final-1",
                "order_analysis_v1",
                "订单分析",
                "AUTO",
                0,
                true,
                rawValue,
                Map.of("type", "object"),
                "{\"amount\":\"" + HIGH_PRECISION + "\"}");

        String json = MAPPER.writeValueAsString(view);
        JsonNode node = MAPPER.readTree(json);
        JsonNode valueNode = node.get("value");

        assertThat(valueNode.get("amount").isTextual()).isTrue();
        assertThat(valueNode.get("amount").asText()).isEqualTo(HIGH_PRECISION);
        assertThat(valueNode.get("nested").get("deep").isTextual()).isTrue();
        assertThat(valueNode.get("nested").get("deep").asText()).isEqualTo("0.10");
        assertThat(json).contains("\"amount\":\"" + HIGH_PRECISION + "\"");
        assertThat(json).doesNotContain("\"amount\":" + HIGH_PRECISION);
    }

    /**
     * Fix #7: invokes the REAL {@link DemoViewMapper#structuredOutput} with a domain
     * {@link OrderAnalysis} record, serializes the returned {@link StructuredOutputView} DTO,
     * and asserts the monetary field is a JSON string.
     */
    @Test
    void viewMapperStructuredOutputFromRecordSerializesBigDecimalAsString() throws Exception {
        OrderAnalysis analysis = new OrderAnalysis(
                "ORD-1", "OK", new BigDecimal(HIGH_PRECISION), List.of("risk"));

        StructuredOutputView view = DemoViewMapper.structuredOutput(
                "run-2",
                "entry-final-2",
                "order_analysis_v1",
                "订单分析",
                "NATIVE_JSON_SCHEMA",
                1,
                true,
                analysis,
                Map.of("type", "object"),
                "{\"amount\":\"" + HIGH_PRECISION + "\"}");

        String json = MAPPER.writeValueAsString(view);
        JsonNode node = MAPPER.readTree(json);
        JsonNode valueNode = node.get("value");

        assertThat(valueNode.get("amount").isTextual()).isTrue();
        assertThat(valueNode.get("amount").asText()).isEqualTo(HIGH_PRECISION);
        assertThat(json).contains("\"amount\":\"" + HIGH_PRECISION + "\"");
        assertThat(json).doesNotContain("\"amount\":" + HIGH_PRECISION);
    }

    /**
     * Fix #7: projects a persisted {@code ToolCall} with a high-precision {@code amount}
     * argument through the REAL {@link DemoViewMapper#message} and asserts the projected DTO
     * serializes the amount as a JSON string, not a JSON number.
     */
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
                .put("content", io.github.kongweiguang.ja.ai.domain.json.JsonArray.of(toolCallBlock))
                .build();
        SessionEntry entry = new SessionEntry(
                "entry-1",
                "session-1",
                null,
                1L,
                EntryType.MESSAGE,
                payload,
                Instant.parse("2026-12-21T10:00:00Z"));

        MessageView view = DemoViewMapper.message(entry, "session-1");
        assertThat(view.toolCalls()).hasSize(1);
        ToolCallView toolCall = view.toolCalls().getFirst();

        String json = MAPPER.writeValueAsString(toolCall);
        JsonNode node = MAPPER.readTree(json);
        JsonNode argsNode = node.get("arguments");

        assertThat(argsNode.get("amount").isTextual()).isTrue();
        assertThat(argsNode.get("amount").asText()).isEqualTo(HIGH_PRECISION);
        assertThat(json).contains("\"amount\":\"" + HIGH_PRECISION + "\"");
        assertThat(json).doesNotContain("\"amount\":" + HIGH_PRECISION);
    }

    /**
     * Fix #7: a persisted tool-call with a ordinary-scale monetary argument (128.50) also
     * serializes as a JSON string through the real mapper.
     */
    @Test
    void viewMapperPersistedToolCallWithOrdinaryAmountSerializesAsString() throws Exception {
        JsonObject arguments = JsonObject.builder()
                .put("orderId", "ORD-2")
                .put("amount", JsonNumber.of(new BigDecimal("128.50")))
                .build();
        JsonObject toolCallBlock = JsonObject.builder()
                .put("type", "tool-call")
                .put("id", "call-2")
                .put("name", "refund_order")
                .put("arguments", arguments)
                .build();
        JsonObject payload = JsonObject.builder()
                .put("type", "assistant")
                .put("content", io.github.kongweiguang.ja.ai.domain.json.JsonArray.of(toolCallBlock))
                .build();
        SessionEntry entry = new SessionEntry(
                "entry-2",
                "session-1",
                null,
                1L,
                EntryType.MESSAGE,
                payload,
                Instant.parse("2026-12-21T10:00:00Z"));

        MessageView view = DemoViewMapper.message(entry, "session-1");
        ToolCallView toolCall = view.toolCalls().getFirst();

        String json = MAPPER.writeValueAsString(toolCall);
        JsonNode node = MAPPER.readTree(json);
        assertThat(node.get("arguments").get("amount").isTextual()).isTrue();
        assertThat(node.get("arguments").get("amount").asText()).isEqualTo("128.50");
    }

    /** Verifies scientific notation never occurs in serialized output. */
    @Test
    void scientificNotationNeverOccurs() throws Exception {
        OrderAnalysis small = new OrderAnalysis(
                "ORD-S", "OK", new BigDecimal("0.00000001"), List.of());
        String json = MAPPER.writeValueAsString(small);
        assertThat(json).doesNotContain("E-");
        assertThat(json).doesNotContain("e-");
        JsonNode node = MAPPER.readTree(json);
        assertThat(node.get("amount").asText()).isEqualTo("0.00000001");

        OrderAnalysis large = new OrderAnalysis(
                "ORD-L", "OK", new BigDecimal("1E+10"), List.of());
        String largeJson = MAPPER.writeValueAsString(large);
        assertThat(largeJson).doesNotContain("E+");
        JsonNode largeNode = MAPPER.readTree(largeJson);
        assertThat(largeNode.get("amount").asText()).isEqualTo("10000000000");
    }
}
