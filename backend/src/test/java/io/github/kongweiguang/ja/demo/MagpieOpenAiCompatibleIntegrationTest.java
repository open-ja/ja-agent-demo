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
 * Offline end-to-end proof of the real OpenAiCompletionsProvider, OkHttp, Ja 1.0 tools, and
 * {@code /api/v1} REST/SSE contract.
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
        assertThat(response.getBody().toString()).doesNotContain(TEST_KEY);
    }

    @AfterEach
    void stopMagpie() throws IOException {
        server.shutdown();
    }

    /** Proves config probing plus reasoning, parallel tool calls (`calculate`), and turn 2. */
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
                        + "\"function\":{\"name\":\"calculate\","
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
        assertThat(probe.path("reply").asText()).isEqualTo("OK");

        RecordedRequest probeRequest = takeRequest();
        assertThat(probeRequest.getPath()).isEqualTo("/v1/chat/completions");
        assertThat(probeRequest.getHeader("Authorization")).isEqualTo("Bearer " + TEST_KEY);

        String sessionId = createSession("live magpie loop");
        JsonNode accepted = startRun(sessionId, "Please use the tools.", "general-assistant", null);
        String runId = accepted.path("runId").asText();
        String events = new SseObservation(port, sessionId, runId).await();
        assertThat(SseObservation.eventNames(events))
                // tool.execution_start is live-only; fast localhost mock replies may complete before
                // the SSE client subscribes, so assert the durable journal milestones instead.
                .contains("message.end", "tool.execution_end", "run.completed");

        RecordedRequest firstTurn = takeRequest();
        JsonNode firstBody = body(firstTurn);
        assertThat(firstBody.path("tools").toString()).contains("system_time", "calculate");

        RecordedRequest secondTurn = takeRequest();
        JsonNode secondBody = body(secondTurn);
        assertThat(secondBody.path("messages").toString())
                .contains("call-time", "call-calc", "system_time", "calculate", "10");
        long toolMessages = StreamSupport.stream(secondBody.path("messages").spliterator(), false)
                .filter(message -> "tool".equals(message.path("role").asText()))
                .count();
        assertThat(toolMessages).isEqualTo(2);

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("messages").toString())
                .contains("Live tool loop completed: 10", "system_time", "calculate");
        assertThat(sessionStore.readTree(SessionKey.of(sessionId)).allEntries().toString())
                .contains("tool-result");

        long modelTurns = meterRegistry.find("ja.demo.model.duration")
                .tags("provider", "magpie", "api", "openai-completions")
                .timers().stream().mapToLong(Timer::count).sum();
        assertThat(modelTurns).isGreaterThanOrEqualTo(2);
    }

    /** Verifies upstream authentication failures stay redacted and never echo credentials. */
    @Test
    void configTestContainsAuthenticationFailureWithoutLeakingSecrets() throws Exception {
        String upstreamSecret = "sk-upstream-should-not-leak-9999";
        server.enqueue(new MockResponse()
                .setResponseCode(401)
                .setHeader("Content-Type", "application/json")
                .setBody("{\"error\":{\"message\":\"bad credential " + upstreamSecret + "\"}}"));

        JsonNode probe = postJson("/api/v1/config/test", Map.of());
        assertThat(probe.path("ok").asBoolean()).isFalse();
        assertThat(probe.path("error").asText()).contains("A0401");
        assertThat(probe.toString()).doesNotContain(TEST_KEY, upstreamSecret, "stackTrace");
        assertThat(takeRequest().getPath()).isEqualTo("/v1/chat/completions");
    }

    private static String sse(String json) {
        return "data: " + json + "\n\n";
    }

    private static MockResponse sseResponse(String... frames) {
        return new MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "text/event-stream")
                .setBody(String.join("", frames));
    }

    private RecordedRequest takeRequest() throws InterruptedException {
        RecordedRequest request = server.takeRequest(5, TimeUnit.SECONDS);
        assertThat(request).as("Expected a local MockWebServer request").isNotNull();
        return request;
    }

    private JsonNode body(RecordedRequest request) throws IOException {
        return objectMapper.readTree(request.getBody().readUtf8());
    }
}
