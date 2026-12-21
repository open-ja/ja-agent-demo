/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.store.jdbc.JdbcSessionStore;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.stream.StreamSupport;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;

/**
 * Offline end-to-end proof of the real OpenAiCompletionsProvider, OkHttp, tools, and web contract.
 *
 * @author kongweiguang
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class MagpieOpenAiCompatibleIntegrationTest extends AbstractRestJsonClient {
    private static final String TEST_KEY = "sk-magpie-test-only-not-a-real-key-5678";
    private static final String MODEL = "auto/deepseek-v4.1-flash";

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private JdbcSessionStore sessionStore;

    @Autowired
    private MeterRegistry meterRegistry;

    @LocalServerPort
    private int port;

    private MockWebServer server;
    private String endpoint;

    /** Starts an isolated local Magpie-compatible endpoint and selects it with a fake manual key. */
    @BeforeEach
    void startMagpieAndSelectLiveRoute() throws IOException {
        server = new MockWebServer();
        server.start();
        endpoint = server.url("/v1").toString().replaceAll("/+$", "");
        Map<String, Object> live = new HashMap<>();
        live.put("mode", "live");
        live.put("provider", "magpie");
        live.put("api", "openai-completions");
        live.put("model", MODEL);
        live.put("endpoint", endpoint);
        live.put("thinkingLevel", "HIGH");
        live.put("apiKey", TEST_KEY);
        ResponseEntity<JsonNode> response = rest.exchange(
                "/api/v1/config", HttpMethod.PUT, new HttpEntity<>(live), JsonNode.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(response.getBody().path("endpoint").asText()).isEqualTo(endpoint);
        assertThat(response.getBody().path("apiKeySource").asText()).isEqualTo("manual");
        assertThat(response.getBody().toString()).doesNotContain(TEST_KEY);
    }

    /** Releases only the local mock server; no external service is ever contacted. */
    @AfterEach
    void stopMagpie() throws IOException {
        server.shutdown();
    }

    /** Proves config probing plus reasoning, parallel tool calls, usage, and the second model turn. */
    @Test
    void liveConfigTestAndRealProviderToolLoopComplete() throws Exception {
        server.enqueue(sseResponse(
                sse("{\"id\":\"probe-id\",\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}"),
                sse("{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],"
                        + "\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}"),
                "data: [DONE]\n\n"));
        server.enqueue(sseResponse(
                sse("{\"id\":\"turn-1\",\"choices\":[{\"delta\":"
                        + "{\"reasoning_content\":\"I should calculate and read time.\"}}]}"),
                sse("{\"choices\":[{\"delta\":{\"tool_calls\":["
                        + "{\"index\":0,\"id\":\"call-time\",\"type\":\"function\","
                        + "\"function\":{\"name\":\"system_time\",\"arguments\":\"{}\"}},"
                        + "{\"index\":1,\"id\":\"call-calc\",\"type\":\"function\","
                        + "\"function\":{\"name\":\"calculator\","
                        + "\"arguments\":\"{\\\"expression\\\":\\\"(10 + 5) * 2 / 3\\\"}\"}}"
                        + "]}}]}"),
                sse("{\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],"
                        + "\"usage\":{\"prompt_tokens\":40,\"completion_tokens\":20,\"total_tokens\":60,"
                        + "\"prompt_tokens_details\":{\"cached_tokens\":4},"
                        + "\"completion_tokens_details\":{\"reasoning_tokens\":8}}}"),
                "data: [DONE]\n\n"));
        server.enqueue(sseResponse(
                sse("{\"id\":\"turn-2\",\"choices\":[{\"delta\":"
                        + "{\"reasoning_content\":\"Tool results are consistent.\"}}]}"),
                sse("{\"choices\":[{\"delta\":{\"content\":\"Live tool loop completed: 10.\"}}]}"),
                sse("{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],"
                        + "\"usage\":{\"prompt_tokens\":80,\"completion_tokens\":30,\"total_tokens\":110,"
                        + "\"completion_tokens_details\":{\"reasoning_tokens\":5}}}"),
                "data: [DONE]\n\n"));

        JsonNode probe = postJson("/api/v1/config/test", Map.of());
        assertThat(probe.path("ok").asBoolean()).isTrue();
        assertThat(probe.path("latencyMs").asLong()).isGreaterThanOrEqualTo(0);
        assertThat(probe.path("model").asText()).isEqualTo(MODEL);
        assertThat(probe.path("reply").asText()).isEqualTo("OK");
        assertThat(probe.has("error")).isTrue();
        assertThat(probe.path("error").isNull()).isTrue();

        RecordedRequest probeRequest = takeRequest();
        assertThat(probeRequest.getPath()).isEqualTo("/v1/chat/completions");
        assertThat(probeRequest.getHeader("Authorization")).isEqualTo("Bearer " + TEST_KEY);
        JsonNode probeBody = body(probeRequest);
        assertThat(probeBody.path("model").asText()).isEqualTo(MODEL);
        assertThat(probeBody.path("stream").asBoolean()).isTrue();
        assertThat(probeBody.path("max_tokens").asInt()).isEqualTo(64);
        assertThat(probeBody.has("reasoning_effort")).isFalse();
        assertThat(probeBody.path("messages").toString()).contains("Reply with exactly OK.");

        JsonNode created = postJson("/api/v1/sessions", Map.of("title", "live magpie loop"));
        String sessionId = created.path("sessionId").asText();
        JsonNode accepted = postJson("/api/v1/sessions/{sessionId}/runs",
                Map.of("text", "Please use the tools."), sessionId);
        String runId = accepted.path("runId").asText();
        String events = new SseObservation(port, runId).await();
        assertThat(SseObservation.eventNames(events).getLast()).isEqualTo("run_completed");
        assertThat(SseObservation.eventNames(events)).contains("tool_start", "tool_end", "message_delta");

        RecordedRequest firstTurn = takeRequest();
        assertThat(firstTurn.getPath()).isEqualTo("/v1/chat/completions");
        assertThat(firstTurn.getHeader("Authorization")).isEqualTo("Bearer " + TEST_KEY);
        JsonNode firstBody = body(firstTurn);
        assertThat(firstBody.path("reasoning_effort").asText()).isEqualTo("high");
        assertThat(firstBody.path("stream_options").path("include_usage").asBoolean()).isTrue();
        assertThat(firstBody.path("tools").toString()).contains("system_time", "calculator");
        assertThat(firstBody.path("messages").toString()).contains("Please use the tools.");

        RecordedRequest secondTurn = takeRequest();
        JsonNode secondBody = body(secondTurn);
        assertThat(secondBody.path("messages").toString())
                .contains("call-time", "call-calc", "system_time", "calculator",
                        "reasoning_content", "I should calculate and read time", "10");
        long toolMessages = StreamSupport.stream(secondBody.path("messages").spliterator(), false)
                .filter(message -> "tool".equals(message.path("role").asText()))
                .count();
        assertThat(toolMessages).isEqualTo(2);

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("messages").toString())
                .contains("I should calculate and read time", "Tool results are consistent",
                        "Live tool loop completed: 10", "system_time", "calculator", "thinking");
        assertThat(sessionStore.loadEntries(SessionKey.of(sessionId)).toString()).contains("tool-result");

        long modelTurns = meterRegistry.find("ja.demo.model.duration")
                .tags("provider", "magpie", "api", "openai-completions")
                .timers().stream().mapToLong(Timer::count).sum();
        assertThat(modelTurns).isGreaterThanOrEqualTo(2);
        assertThat(meterRegistry.find("ja.demo.model.tokens")
                .tags("provider", "magpie", "api", "openai-completions", "category", "total")
                .counter()
                .count()).isGreaterThanOrEqualTo(170.0);
        assertThat(server.getRequestCount()).isEqualTo(3);
    }

    /** Verifies upstream authentication failures stay data-only and never echo either credential. */
    @Test
    void configTestContainsAuthenticationFailureWithoutLeakingSecrets() throws Exception {
        String upstreamSecret = "sk-upstream-should-not-leak-9999";
        server.enqueue(new MockResponse()
                .setResponseCode(401)
                .setHeader("Content-Type", "application/json")
                .setBody("{\"error\":{\"message\":\"bad credential " + upstreamSecret + "\"}}"));

        JsonNode probe = postJson("/api/v1/config/test", Map.of());
        assertThat(probe.path("ok").asBoolean()).isFalse();
        assertThat(probe.path("latencyMs").asLong()).isGreaterThanOrEqualTo(0);
        assertThat(probe.path("model").asText()).isEqualTo(MODEL);
        assertThat(probe.path("reply").isNull()).isTrue();
        assertThat(probe.path("error").asText()).contains("A0401");
        assertThat(probe.toString()).doesNotContain(TEST_KEY, upstreamSecret, "stackTrace");
        assertThat(takeRequest().getPath()).isEqualTo("/v1/chat/completions");
        assertThat(server.getRequestCount()).isEqualTo(1);
        assertThat(getJson("/api/v1/config").toString()).doesNotContain(TEST_KEY);
    }

    /** Wraps one JSON payload as an SSE data frame. */
    private static String sse(String json) {
        return "data: " + json + "\n\n";
    }

    /** Creates one complete local streaming response. */
    private static MockResponse sseResponse(String... frames) {
        return new MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(String.join("", frames));
    }

    /** Takes one local request with a bounded wait. */
    private RecordedRequest takeRequest() throws InterruptedException {
        RecordedRequest request = server.takeRequest(5, TimeUnit.SECONDS);
        assertThat(request).as("Expected a local MockWebServer request").isNotNull();
        return request;
    }

    /** Parses a recorded request body without logging its authorization header. */
    private JsonNode body(RecordedRequest request) throws IOException {
        return objectMapper.readTree(request.getBody().readUtf8());
    }

}
