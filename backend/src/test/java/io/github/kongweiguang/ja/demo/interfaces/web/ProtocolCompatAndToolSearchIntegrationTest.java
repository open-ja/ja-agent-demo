/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.demo.application.DemoProperties;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.protocol.aisdk.AiSdkProtocolAdapter;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;

/**
 * End-to-end integration tests covering:
 *
 * <ul>
 *   <li>Enriched {@code GET /api/v1/capabilities} exposing {@code toolSearchEnabled}, per-tool
 *       {@code deferred}/{@code tags}, and all five protocol adapter descriptors;
 *   <li>On-demand deferred tool discovery via {@code tool_search} unlocking {@code lookup_invoice};
 *   <li>All five {@code /api/v1/compat/*} protocol gateway endpoints (streaming, non-streaming,
 *       pre-SSE HTTP 400 error framing, and Studio session isolation).
 * </ul>
 *
 * @author kongweiguang
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class ProtocolCompatAndToolSearchIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @LocalServerPort
    private int port;

    @Autowired
    private TestRestTemplate rest;

    @Autowired
    private DemoProperties demoProperties;

    @Autowired
    private DemoRuntimeManager runtimeManager;

    private final HttpClient httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .build();

    @BeforeEach
    void ensureDemoMode() {
        ResponseEntity<JsonNode> response = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of("mode", "demo", "clearApiKey", true)),
                JsonNode.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
    }

    /** Verifies {@code GET /api/v1/capabilities} matches the exact frontend contract. */
    @Test
    void capabilitiesExposesToolSearchDeferredFlagsTagsAndAllFiveProtocols() {
        JsonNode body = rest.getForObject("/api/v1/capabilities", JsonNode.class);
        assertThat(body).isNotNull();
        assertThat(body.path("toolSearchEnabled").asBoolean()).isTrue();

        Map<String, JsonNode> toolsByName = new LinkedHashMap<>();
        body.path("tools").forEach(node -> toolsByName.put(node.path("name").asText(), node));

        assertThat(toolsByName).containsKeys(
                "system_time",
                "calculate",
                "tool_search",
                "lookup_invoice",
                "inspect_service_health",
                "query_support_ticket",
                "get_sla_policy");

        assertThat(toolsByName.get("system_time").path("deferred").asBoolean()).isFalse();
        assertThat(toolsByName.get("tool_search").path("deferred").asBoolean()).isFalse();

        assertDeferredTool(toolsByName.get("lookup_invoice"), "billing", "finance");
        assertDeferredTool(toolsByName.get("inspect_service_health"), "health", "monitoring", "ops");
        assertDeferredTool(toolsByName.get("query_support_ticket"), "crm", "support");
        assertDeferredTool(toolsByName.get("get_sla_policy"), "compliance", "policy");

        JsonNode protocols = body.path("protocols");
        assertThat(protocols.isArray()).isTrue();
        assertThat(protocols).hasSize(5);

        assertProtocol(protocols.get(0),
                "openai-chat", "OpenAI Chat Completions", true, true,
                "/api/v1/compat/openai/chat/completions", "text/event-stream; charset=utf-8",
                Map.of(), "OpenAI /v1/chat/completions compatible SSE & JSON");
        assertProtocol(protocols.get(1),
                "anthropic-messages", "Anthropic Messages", true, true,
                "/api/v1/compat/anthropic/messages", "text/event-stream; charset=utf-8",
                Map.of(), "Anthropic Messages API named-event SSE & JSON");
        assertProtocol(protocols.get(2),
                "google-gemini", "Google Gemini", true, true,
                "/api/v1/compat/gemini/generate", "text/event-stream; charset=utf-8",
                Map.of(), "Gemini generateContent / streamGenerateContent?alt=sse");
        assertProtocol(protocols.get(3),
                "ag-ui", "AG-UI 1.0", true, false,
                "/api/v1/compat/agui/run", "text/event-stream; charset=utf-8",
                Map.of(), "AG-UI 1.0 agent-user interaction event stream");
        assertProtocol(protocols.get(4),
                "vercel-ai-sdk", "Vercel AI SDK v1", true, true,
                "/api/v1/compat/aisdk/chat", "text/event-stream; charset=utf-8",
                Map.of("x-vercel-ai-ui-message-stream", "v1", "Cache-Control", "no-cache"),
                "Vercel AI SDK v5+/v6 useChat UI message stream");
    }

    /** Verifies {@code tool_search} dynamically unlocks and executes {@code lookup_invoice} in demo mode. */
    @Test
    void deferredToolSearchUnlocksAndExecutesLookupInvoice() {
        ResponseEntity<JsonNode> sessionResp = rest.postForEntity(
                "/api/v1/sessions", Map.of("title", "Deferred tool search test"), JsonNode.class);
        assertThat(sessionResp.getStatusCode()).isEqualTo(HttpStatus.CREATED);
        String sessionId = sessionResp.getBody().path("sessionId").asText();

        Map<String, Object> runReq = new HashMap<>();
        runReq.put("text", "使用延迟工具查发票 INV-2026-8801");
        runReq.put("profileId", "general-assistant");
        runReq.put("outputMode", "NONE");
        runReq.put("operationKey", "deferred-" + UUID.randomUUID());

        ResponseEntity<JsonNode> startResp = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs", runReq, JsonNode.class, sessionId);
        assertThat(startResp.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String runId = startResp.getBody().path("runId").asText();

        awaitRunCompleted(sessionId, runId);

        JsonNode detail = rest.getForObject("/api/v1/sessions/{sid}", JsonNode.class, sessionId);
        assertThat(detail).isNotNull();
        String serialized = detail.toString();
        assertThat(serialized)
                .contains("tool_search", "lookup_invoice", "INV-2026-8801", "128.00")
                .doesNotContain("(no result returned)");
    }

    /** Verifies OpenAI Chat Completions streaming, non-streaming, and HTTP 400 error framing. */
    @Test
    void openAiCompatEndpointSupportsStreamingNonStreamingAndInvalidInputErrors() throws Exception {
        // Non-streaming
        String nonStreamBody = """
                {
                  "model": "ja-demo-sim",
                  "stream": false,
                  "messages": [{"role": "user", "content": "你好，介绍一下 Ja"}]
                }
                """;
        HttpResponse<String> nonStream = post("/api/v1/compat/openai/chat/completions", nonStreamBody, null);
        assertThat(nonStream.statusCode()).isEqualTo(200);
        assertThat(nonStream.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode json = JSON.readTree(nonStream.body());
        assertThat(json.path("object").asText()).isEqualTo("chat.completion");
        assertThat(json.path("id").asText()).startsWith("chatcmpl-");
        assertThat(json.path("choices").get(0).path("message").path("role").asText()).isEqualTo("assistant");
        assertThat(json.path("choices").get(0).path("message").path("content").asText()).isNotBlank();
        assertThat(json.path("usage").has("total_tokens")).isTrue();

        // Streaming
        String streamBody = """
                {
                  "model": "ja-demo-sim",
                  "stream": true,
                  "stream_options": {"include_usage": true},
                  "messages": [{"role": "user", "content": "你好"}]
                }
                """;
        HttpResponse<String> stream = post("/api/v1/compat/openai/chat/completions", streamBody, "text/event-stream");
        assertThat(stream.statusCode()).isEqualTo(200);
        assertThat(stream.headers().firstValue("content-type").orElse(""))
                .contains("text/event-stream");
        assertThat(stream.body())
                .contains("\"chat.completion.chunk\"")
                .contains("\"usage\"")
                .contains("data:[DONE]");

        // Malformed JSON with Accept: text/event-stream must still return HTTP 400 JSON before SSE commit
        HttpResponse<String> badJson = post("/api/v1/compat/openai/chat/completions", "{bad json", "text/event-stream");
        assertThat(badJson.statusCode()).isEqualTo(400);
        assertThat(badJson.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode errorJson = JSON.readTree(badJson.body());
        assertThat(errorJson.path("error").path("type").asText()).isEqualTo("invalid_request_error");
        assertThat(errorJson.path("error").path("message").asText()).isNotBlank();
    }

    /** Verifies Anthropic Messages streaming, non-streaming, and HTTP 400 error framing. */
    @Test
    void anthropicCompatEndpointSupportsStreamingNonStreamingAndInvalidInputErrors() throws Exception {
        String nonStreamBody = """
                {
                  "model": "claude-demo",
                  "max_tokens": 512,
                  "stream": false,
                  "messages": [{"role": "user", "content": "你好"}]
                }
                """;
        HttpResponse<String> nonStream = post("/api/v1/compat/anthropic/messages", nonStreamBody, null);
        assertThat(nonStream.statusCode()).isEqualTo(200);
        assertThat(nonStream.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode json = JSON.readTree(nonStream.body());
        assertThat(json.path("type").asText()).isEqualTo("message");
        assertThat(json.path("role").asText()).isEqualTo("assistant");
        assertThat(json.path("id").asText()).startsWith("msg_");
        assertThat(json.path("content").isArray()).isTrue();
        assertThat(json.path("content").size()).isGreaterThan(0);

        String streamBody = """
                {
                  "model": "claude-demo",
                  "max_tokens": 512,
                  "stream": true,
                  "messages": [{"role": "user", "content": "你好"}]
                }
                """;
        HttpResponse<String> stream = post("/api/v1/compat/anthropic/messages", streamBody, "text/event-stream");
        assertThat(stream.statusCode()).isEqualTo(200);
        assertThat(stream.headers().firstValue("content-type").orElse(""))
                .contains("text/event-stream");
        assertThat(stream.body())
                .contains("event:message_start")
                .contains("event:content_block_delta")
                .contains("event:message_delta")
                .contains("event:message_stop")
                .doesNotContain("[DONE]");

        HttpResponse<String> badJson = post("/api/v1/compat/anthropic/messages", "{\"messages\":[]}", null);
        assertThat(badJson.statusCode()).isEqualTo(400);
        assertThat(badJson.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode errorJson = JSON.readTree(badJson.body());
        assertThat(errorJson.path("type").asText()).isEqualTo("error");
        assertThat(errorJson.path("error").path("type").asText()).isEqualTo("invalid_request_error");
    }

    /** Verifies Google Gemini streaming ({@code ?alt=sse}), non-streaming, and HTTP 400 error framing. */
    @Test
    void geminiCompatEndpointSupportsStreamingNonStreamingAndInvalidInputErrors() throws Exception {
        String payload = """
                {
                  "contents": [{"role": "user", "parts": [{"text": "你好"}]}]
                }
                """;
        HttpResponse<String> nonStream = post("/api/v1/compat/gemini/generate", payload, null);
        assertThat(nonStream.statusCode()).isEqualTo(200);
        assertThat(nonStream.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode json = JSON.readTree(nonStream.body());
        assertThat(json.path("candidates").get(0).path("content").path("role").asText()).isEqualTo("model");
        assertThat(json.path("candidates").get(0).path("finishReason").asText()).isEqualTo("STOP");
        assertThat(json.path("usageMetadata").has("totalTokenCount")).isTrue();

        HttpResponse<String> stream = post("/api/v1/compat/gemini/generate?alt=sse", payload, "text/event-stream");
        assertThat(stream.statusCode()).isEqualTo(200);
        assertThat(stream.headers().firstValue("content-type").orElse(""))
                .contains("text/event-stream");
        assertThat(stream.body())
                .contains("\"candidates\"")
                .contains("\"finishReason\":\"STOP\"")
                .doesNotContain("[DONE]");

        HttpResponse<String> badJson = post("/api/v1/compat/gemini/generate?alt=sse", "{invalid", "text/event-stream");
        assertThat(badJson.statusCode()).isEqualTo(400);
        assertThat(badJson.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode errorJson = JSON.readTree(badJson.body());
        assertThat(errorJson.path("error").path("code").asInt()).isEqualTo(400);
        assertThat(errorJson.path("error").path("status").asText()).isEqualTo("INVALID_ARGUMENT");
    }

    /** Verifies AG-UI 1.0 SSE streaming and pre-SSE HTTP 400 {@code RUN_ERROR} framing. */
    @Test
    void agUiCompatEndpointStreamsEventsAndFormatsInvalidInputErrors() throws Exception {
        String payload = """
                {
                  "threadId": "agui-thread-1",
                  "runId": "agui-run-%s",
                  "messages": [{"id": "m1", "role": "user", "content": "你好"}]
                }
                """.formatted(UUID.randomUUID());
        HttpResponse<String> stream = post("/api/v1/compat/agui/run", payload, "text/event-stream");
        assertThat(stream.statusCode()).isEqualTo(200);
        assertThat(stream.headers().firstValue("content-type").orElse(""))
                .contains("text/event-stream");
        assertThat(stream.body())
                .contains("\"RUN_STARTED\"")
                .contains("\"TEXT_MESSAGE_START\"")
                .contains("\"TEXT_MESSAGE_CONTENT\"")
                .contains("\"TEXT_MESSAGE_END\"")
                .contains("\"RUN_FINISHED\"");

        HttpResponse<String> badJson = post("/api/v1/compat/agui/run", "{broken", "text/event-stream");
        assertThat(badJson.statusCode()).isEqualTo(400);
        assertThat(badJson.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode errorJson = JSON.readTree(badJson.body());
        assertThat(errorJson.path("type").asText()).isEqualTo("RUN_ERROR");
        assertThat(errorJson.path("message").asText()).isNotBlank();
    }

    /** Verifies Vercel AI SDK v1 SSE header/stream, {@code ?stream=false} JSON, error framing, and session isolation. */
    @Test
    void aiSdkCompatEndpointSupportsStreamingNonStreamingErrorFramingAndIsolatesSessions() throws Exception {
        int studioSessionsBefore = rest.getForObject("/api/v1/sessions", JsonNode.class).size();

        String payload = """
                {
                  "id": "chat-aisdk-%s",
                  "messages": [
                    {
                      "id": "u1",
                      "role": "user",
                      "parts": [{"type": "text", "text": "你好"}]
                    }
                  ]
                }
                """.formatted(UUID.randomUUID());

        HttpResponse<String> stream = post("/api/v1/compat/aisdk/chat", payload, "text/event-stream");
        assertThat(stream.statusCode()).isEqualTo(200);
        assertThat(stream.headers().firstValue("content-type").orElse(""))
                .contains("text/event-stream");
        assertThat(stream.headers().firstValue(AiSdkProtocolAdapter.STREAM_PROTOCOL_HEADER).orElse(""))
                .isEqualTo(AiSdkProtocolAdapter.STREAM_PROTOCOL_VERSION);
        assertThat(stream.body())
                .contains("\"type\":\"text-start\"")
                .contains("\"type\":\"text-delta\"")
                .contains("\"type\":\"finish\"")
                .contains("data:[DONE]");

        String nonStreamPayload = """
                {
                  "id": "chat-aisdk-sync-%s",
                  "messages": [
                    {
                      "id": "u2",
                      "role": "user",
                      "parts": [{"type": "text", "text": "你好"}]
                    }
                  ]
                }
                """.formatted(UUID.randomUUID());
        HttpResponse<String> nonStream = post("/api/v1/compat/aisdk/chat?stream=false", nonStreamPayload, null);
        assertThat(nonStream.statusCode()).isEqualTo(200);
        assertThat(nonStream.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode json = JSON.readTree(nonStream.body());
        assertThat(json.path("messageId").asText()).startsWith("msg_");
        assertThat(json.path("parts").isArray()).isTrue();
        assertThat(json.path("finishReason").asText()).isEqualTo("stop");
        assertThat(json.path("metadata").path("usage").has("totalTokens")).isTrue();

        HttpResponse<String> badJson = post("/api/v1/compat/aisdk/chat", "", "text/event-stream");
        assertThat(badJson.statusCode()).isEqualTo(400);
        assertThat(badJson.headers().firstValue("content-type").orElse(""))
                .contains("application/json");
        JsonNode errorJson = JSON.readTree(badJson.body());
        assertThat(errorJson.path("type").asText()).isEqualTo("error");
        assertThat(errorJson.path("errorText").asText()).isNotBlank();

        // Compat calls must live under the isolated :compat partition and never clutter Studio sessions.
        int studioSessionsAfter = rest.getForObject("/api/v1/sessions", JsonNode.class).size();
        assertThat(studioSessionsAfter).isEqualTo(studioSessionsBefore);
    }

    /**
     * Verifies missing trusted-proxy operator identity ({@code ResponseStatusException(401)}) is
     * translated into HTTP 401 protocol JSON rather than HTTP 500.
     */
    @Test
    void trustedProxyMissingOperatorHeaderReturnsHttp401ProtocolError() throws Exception {
        boolean previous = demoProperties.isTrustedProxyMode();
        demoProperties.setTrustedProxyMode(true);
        try {
            String payload = """
                    {
                      "model": "ja-demo-sim",
                      "stream": false,
                      "messages": [{"role": "user", "content": "你好"}]
                    }
                    """;
            HttpResponse<String> response =
                    post("/api/v1/compat/openai/chat/completions", payload, "text/event-stream");
            assertThat(response.statusCode()).isEqualTo(401);
            assertThat(response.headers().firstValue("content-type").orElse(""))
                    .contains("application/json");
            JsonNode errorJson = JSON.readTree(response.body());
            assertThat(errorJson.path("error").path("type").asText())
                    .isEqualTo("authentication_error");
            assertThat(errorJson.path("error").path("message").asText()).isNotBlank();
        } finally {
            demoProperties.setTrustedProxyMode(previous);
        }
    }

    /**
     * Verifies compat runs use the dedicated non-blocking {@code compat-assistant} profile so
     * refund/approval prompts never leave orphaned {@code SUSPENDED} runs blocking config updates.
     */
    @Test
    void compatRunNeverSuspendsOnRefundApprovalPromptAndAllowsConfigUpdate() throws Exception {
        String refundPayload = """
                {
                  "model": "ja-demo-sim",
                  "stream": false,
                  "messages": [{"role": "user", "content": "演示一笔退款审批：订单 ORD-20261221-1024 金额 128 元"}]
                }
                """;
        HttpResponse<String> response =
                post("/api/v1/compat/openai/chat/completions", refundPayload, null);
        assertThat(response.statusCode()).isEqualTo(200);
        JsonNode json = JSON.readTree(response.body());
        assertThat(json.path("choices").get(0).path("message").path("content").asText()).isNotBlank();
        assertThat(runtimeManager.waitingRunCount()).isZero();

        ResponseEntity<JsonNode> configUpdate = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of("mode", "demo")),
                JsonNode.class);
        assertThat(configUpdate.getStatusCode()).isEqualTo(HttpStatus.OK);
    }

    private HttpResponse<String> post(String path, String body, String accept) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body));
        if (accept != null) {
            builder.header("Accept", accept);
        }
        return httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private void awaitRunCompleted(String sessionId, String runId) {
        Instant deadline = Instant.now().plusSeconds(15);
        while (Instant.now().isBefore(deadline)) {
            JsonNode snapshot = rest.getForObject(
                    "/api/v1/sessions/{sid}/runs/{rid}", JsonNode.class, sessionId, runId);
            if (snapshot != null) {
                String state = snapshot.path("state").asText();
                if ("COMPLETED".equals(state)) {
                    return;
                }
                if ("FAILED".equals(state) || "CANCELLED".equals(state)) {
                    throw new AssertionError("Run ended in unexpected state: " + state);
                }
            }
            try {
                Thread.sleep(50L);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new AssertionError(error);
            }
        }
        throw new AssertionError("Timed out waiting for run " + runId + " to reach COMPLETED");
    }

    private static void assertDeferredTool(JsonNode node, String... expectedTags) {
        assertThat(node).isNotNull();
        assertThat(node.path("deferred").asBoolean()).isTrue();
        List<String> actualTags = new java.util.ArrayList<>();
        node.path("tags").forEach(tag -> actualTags.add(tag.asText()));
        assertThat(actualTags).containsExactly(expectedTags);
    }

    private static void assertProtocol(
            JsonNode node,
            String id,
            String name,
            boolean streaming,
            boolean nonStreaming,
            String endpoint,
            String contentType,
            Map<String, String> expectedHeaders,
            String description) {
        assertThat(node.path("id").asText()).isEqualTo(id);
        assertThat(node.path("name").asText()).isEqualTo(name);
        assertThat(node.path("streaming").asBoolean()).isEqualTo(streaming);
        assertThat(node.path("nonStreaming").asBoolean()).isEqualTo(nonStreaming);
        assertThat(node.path("endpoint").asText()).isEqualTo(endpoint);
        assertThat(node.path("contentType").asText()).isEqualTo(contentType);
        assertThat(node.path("description").asText()).isEqualTo(description);
        JsonNode headers = node.path("headers");
        assertThat(headers.size()).isEqualTo(expectedHeaders.size());
        expectedHeaders.forEach((key, value) ->
                assertThat(headers.path(key).asText()).isEqualTo(value));
    }
}
