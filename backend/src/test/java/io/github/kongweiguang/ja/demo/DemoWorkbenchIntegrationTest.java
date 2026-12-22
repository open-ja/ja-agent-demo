/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.store.jdbc.JdbcSessionStore;
import io.micrometer.core.instrument.MeterRegistry;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.StreamSupport;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;

/**
 * Full offline Spring Boot integration coverage for the frozen workbench REST and SSE contract.
 *
 * @author kongweiguang
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class DemoWorkbenchIntegrationTest extends AbstractRestJsonClient {
    private static final String TEST_KEY = "sk-test-only-not-a-real-credential-1234";

    @Autowired
    private JdbcSessionStore sessionStore;

    @Autowired
    private MeterRegistry meterRegistry;

    @LocalServerPort
    private int port;

    /** Forces an offline deterministic route without clearing or reading any real credential file. */
    @BeforeEach
    void resetDemoConfiguration() {
        JsonNode response = putJson("/api/v1/config", Map.of(
                "mode", "demo",
                "clearApiKey", true));
        assertThat(response.path("mode").asText()).isEqualTo("demo");
        assertThat(response.path("hasApiKey").asBoolean()).isFalse();
    }

    /** Verifies health, redaction, capabilities, both Skills, and the offline connection probe. */
    @Test
    void healthConfigurationCapabilitiesAndSkillsMatchContract() {
        HttpHeaders headers = new HttpHeaders();
        headers.set("X-Request-Id", "health-test-123");
        ResponseEntity<JsonNode> healthResponse = rest.exchange(
                "/api/v1/health", HttpMethod.GET, new HttpEntity<>(headers), JsonNode.class);
        assertThat(healthResponse.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(healthResponse.getHeaders().getFirst("X-Request-Id")).isEqualTo("health-test-123");
        JsonNode health = healthResponse.getBody();
        assertThat(health.path("status").asText()).isEqualTo("UP");
        assertThat(health.path("javaVersion").asText()).contains("21");
        assertThat(health.path("store").asText()).isEqualTo("jdbc");
        assertThat(health.path("activeRuns").asInt()).isZero();

        JsonNode config = getJson("/api/v1/config");
        assertThat(config.path("mode").asText()).isEqualTo("demo");
        assertThat(config.path("provider").asText()).isEqualTo("demo");
        assertThat(config.path("api").asText()).isEqualTo("demo-sim");
        assertThat(config.path("model").asText()).isEqualTo("ja-demo-sim");
        assertThat(config.path("hasApiKey").asBoolean()).isFalse();
        assertThat(config.path("apiKeySource").asText()).isEqualTo("none");
        assertThat(config.path("apiKeyMask").asText()).isEmpty();
        assertThat(config.path("thinkingLevel").asText()).isEqualTo("MEDIUM");
        assertThat(config.path("toolExecutionMode").asText()).isEqualTo("PARALLEL");
        assertThat(config.path("maxTurns").asInt()).isEqualTo(12);
        assertThat(config.has("systemPrompt")).isTrue();
        JsonNode configModelCaps = config.path("modelCapabilities");
        assertThat(configModelCaps.path("inputModalities").toString())
                .contains("TEXT", "IMAGE", "PDF", "TEXT_DOCUMENT");
        assertThat(configModelCaps.path("allowedMimeTypes").toString())
                .contains("image/png", "application/pdf", "text/plain");

        JsonNode capabilities = getJson("/api/v1/capabilities");
        List<String> toolNames = new ArrayList<>();
        capabilities.path("tools").forEach(tool -> toolNames.add(tool.path("name").asText()));
        assertThat(toolNames).contains(
                "system_time", "server_metrics", "calculator", "knowledge_search",
                "batch_diagnostic_job", "read_skill");
        JsonNode batch = StreamSupport.stream(capabilities.path("tools").spliterator(), false)
                .filter(tool -> "batch_diagnostic_job".equals(tool.path("name").asText()))
                .findFirst()
                .orElseThrow();
        assertThat(batch.path("readOnly").asBoolean()).isFalse();
        assertThat(batch.path("concurrencySafe").asBoolean()).isFalse();
        assertThat(batch.has("requiresApproval")).isTrue();
        assertThat(batch.has("inputSchema")).isTrue();
        assertThat(capabilities.path("skills").size()).isEqualTo(2);
        assertThat(capabilities.path("skills").toString())
                .contains("incident-triage", "java-backend-review");
        assertThat(capabilities.has("mcpServers")).isTrue();
        assertThat(capabilities.path("modelCapabilities").path("inputModalities").toString())
                .contains("TEXT", "IMAGE", "PDF", "TEXT_DOCUMENT");
        assertThat(capabilities.path("modelCapabilities").path("allowedMimeTypes").toString())
                .contains("image/png", "application/pdf", "text/plain");

        assertThat(getJson("/api/v1/skills/incident-triage").path("body").asText())
                .contains("指标采集", "根因定位");
        assertThat(getJson("/api/v1/skills/java-backend-review").path("body").asText())
                .contains("DDD", "Spring Boot 3.5", "ProblemDetail");

        JsonNode probe = postJson("/api/v1/config/test", Map.of());
        assertThat(probe.path("ok").asBoolean()).isTrue();
        assertThat(probe.path("latencyMs").asLong()).isGreaterThanOrEqualTo(0);
        assertThat(probe.path("model").asText()).isEqualTo("ja-demo-sim");
        assertThat(probe.path("reply").asText()).contains("no network request");
        assertThat(probe.has("error")).isTrue();
        assertThat(probe.path("error").isNull()).isTrue();
    }

    /** Verifies write-only keys, source reporting, safe errors, and history across runtime swaps. */
    @Test
    void configurationMasksKeysAndPreservesDurableHistory() throws Exception {
        String sessionId = createSession("config history");
        String runId = startRun(sessionId, "配置切换前的历史", null).path("runId").asText();
        new SseObservation(port, runId).await();
        JsonNode beforeSwitch = getJson("/api/v1/sessions/{sessionId}", sessionId);
        int messageCount = beforeSwitch.path("messages").size();
        assertThat(messageCount).isGreaterThan(0);
        assertThat(beforeSwitch.path("title").asText()).isEqualTo("config history");

        Map<String, Object> live = new HashMap<>();
        live.put("mode", "live");
        live.put("provider", "magpie");
        live.put("api", "openai-completions");
        live.put("model", "auto/deepseek-v4.1-flash");
        live.put("endpoint", "http://127.0.0.1:3425/v1");
        live.put("apiKey", TEST_KEY);
        JsonNode updated = putJson("/api/v1/config", live);
        assertThat(updated.path("mode").asText()).isEqualTo("live");
        assertThat(updated.path("provider").asText()).isEqualTo("magpie");
        assertThat(updated.path("endpoint").asText()).isEqualTo("http://127.0.0.1:3425/v1");
        assertThat(updated.path("hasApiKey").asBoolean()).isTrue();
        assertThat(updated.path("apiKeySource").asText()).isEqualTo("manual");
        assertThat(updated.path("apiKeyMask").asText()).isEqualTo("sk-****");
        assertThat(updated.has("apiKey")).isFalse();
        assertThat(updated.toString()).doesNotContain(TEST_KEY);
        JsonNode liveModalities = updated.path("modelCapabilities").path("inputModalities");
        assertThat(liveModalities.toString()).contains("TEXT", "TEXT_DOCUMENT");
        assertThat(liveModalities.toString()).doesNotContain("IMAGE", "PDF");
        JsonNode liveMimes = updated.path("modelCapabilities").path("allowedMimeTypes");
        assertThat(liveMimes.toString()).contains("text/plain", "text/markdown", "text/csv", "application/json");
        assertThat(liveMimes.toString()).doesNotContain("application/pdf", "image/png");
        JsonNode liveCaps = getJson("/api/v1/capabilities").path("modelCapabilities");
        assertThat(liveCaps.path("allowedMimeTypes").toString())
                .contains("text/plain", "application/json")
                .doesNotContain("application/pdf", "image/png");
        assertThat(getJson("/api/v1/config").toString()).doesNotContain(TEST_KEY);
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("messages").size())
                .isEqualTo(messageCount);
        assertThat(sessionStore.loadEntries(SessionKey.of(sessionId))).isNotEmpty();

        Map<String, Object> clear = new HashMap<>(live);
        clear.remove("apiKey");
        clear.put("clearApiKey", true);
        JsonNode cleared = putJson("/api/v1/config", clear);
        assertThat(cleared.path("apiKeySource").asText()).isNotIn("manual", "local-pi");
        assertThat(cleared.toString()).doesNotContain(TEST_KEY);
        if ("none".equals(cleared.path("apiKeySource").asText())) {
            assertThat(cleared.path("hasApiKey").asBoolean()).isFalse();
        } else {
            assertThat(cleared.path("apiKeySource").asText()).isEqualTo("env");
            assertThat(cleared.path("hasApiKey").asBoolean()).isTrue();
        }

        Map<String, Object> invalid = new HashMap<>(live);
        invalid.put("clearApiKey", true);
        HttpHeaders headers = new HttpHeaders();
        headers.set("X-Request-Id", "config-error-123");
        headers.setContentType(MediaType.APPLICATION_JSON);
        ResponseEntity<JsonNode> error = rest.exchange(
                "/api/v1/config", HttpMethod.PUT, new HttpEntity<>(invalid, headers), JsonNode.class);
        assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(error.getHeaders().getContentType().toString()).contains("application/problem+json");
        assertThat(error.getBody().path("code").asText()).isEqualTo("A0400");
        assertThat(error.getBody().path("requestId").asText()).isEqualTo("config-error-123");
        assertThat(error.getBody().path("retryable").asBoolean()).isFalse();
        assertThat(error.getBody().toString()).doesNotContain(TEST_KEY, "stackTrace");

        Map<String, Object> unsafeEndpoint = new HashMap<>(live);
        unsafeEndpoint.remove("apiKey");
        unsafeEndpoint.put("endpoint", "http://user:password@127.0.0.1:3425/v1");
        ResponseEntity<JsonNode> endpointError = rest.exchange(
                "/api/v1/config", HttpMethod.PUT, new HttpEntity<>(unsafeEndpoint), JsonNode.class);
        assertThat(endpointError.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(endpointError.getBody().toString()).doesNotContain("password", "user:password");
    }

    /** Covers create, list, rename, detail, validation, delete, and RFC 7807 missing-session errors. */
    @Test
    void sessionCrudAndProblemDetailContract() {
        JsonNode created = postJson("/api/v1/sessions", Map.of("title", "before"));
        String sessionId = created.path("sessionId").asText();
        assertThat(sessionId).isNotBlank();
        assertThat(created.path("title").asText()).isEqualTo("before");
        assertThat(created.path("version").asLong()).isZero();
        assertThat(created.path("messageCount").asInt()).isZero();
        assertThat(created.has("activeRunId")).isTrue();
        assertThat(created.path("activeRunId").isNull()).isTrue();
        assertThat(getJson("/api/v1/sessions").toString()).contains(sessionId);

        JsonNode renamed = rest.exchange(
                        "/api/v1/sessions/{sessionId}", HttpMethod.PATCH,
                        new HttpEntity<>(Map.of("title", "after")), JsonNode.class, sessionId)
                .getBody();
        assertThat(renamed.path("title").asText()).isEqualTo("after");
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("title").asText())
                .isEqualTo("after");

        ResponseEntity<JsonNode> invalid = rest.exchange(
                "/api/v1/sessions/{sessionId}", HttpMethod.PATCH,
                new HttpEntity<>(Map.of("title", " ")), JsonNode.class, sessionId);
        assertThat(invalid.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        assertThat(invalid.getBody().path("code").asText()).isEqualTo("A0400");
        assertThat(invalid.getBody().path("requestId").asText()).isNotBlank();

        ResponseEntity<JsonNode> deleted = rest.exchange(
                "/api/v1/sessions/{sessionId}", HttpMethod.DELETE,
                HttpEntity.EMPTY, JsonNode.class, sessionId);
        assertThat(deleted.getStatusCode()).isEqualTo(HttpStatus.NO_CONTENT);
        ResponseEntity<JsonNode> missing = rest.getForEntity(
                "/api/v1/sessions/{sessionId}", JsonNode.class, sessionId);
        assertThat(missing.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
        assertThat(missing.getHeaders().getContentType().toString()).contains("application/problem+json");
        assertThat(missing.getBody().path("code").asText()).isEqualTo("A0404");
        assertThat(missing.getBody().path("retryable").asBoolean()).isFalse();
        assertThat(missing.getBody().toString()).doesNotContain("stackTrace", "Exception");
    }

    /** Verifies real SSE framing, parallel tool batch shape, replay, idempotency, and audit metrics. */
    @Test
    void incidentRunStreamsParallelToolsAndSupportsReplay() throws Exception {
        String sessionId = createSession("incident demo");
        String operationKey = "incident-" + UUID.randomUUID();
        Map<String, Object> runRequest = new HashMap<>();
        runRequest.put("text", "排查指标并给出修复建议");
        runRequest.put("operationKey", operationKey);
        JsonNode accepted = postJson("/api/v1/sessions/{sessionId}/runs", runRequest, sessionId);
        String runId = accepted.path("runId").asText();
        assertThat(accepted.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(accepted.path("state").asText()).isNotBlank();

        String events = new SseObservation(port, runId).await();
        List<String> names = SseObservation.eventNames(events);
        assertThat(names.getFirst()).isEqualTo("run_started");
        assertThat(names.getLast()).isEqualTo("run_completed");
        assertThat(names).contains("message_delta", "tool_start", "tool_end");
        assertThat(events).contains("server_metrics", "system_time", "read_skill", "incident-triage");
        int firstToolEnd = names.indexOf("tool_end");
        assertThat(firstToolEnd).isGreaterThan(0);
        assertThat(names.subList(0, firstToolEnd).stream()
                .filter("tool_start"::equals)
                .count()).isGreaterThanOrEqualTo(3);

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("messages").toString())
                .contains("server_metrics", "system_time", "read_skill", "诊断报告", "thinking");
        JsonNode assistantWithTools = StreamSupport.stream(detail.path("messages").spliterator(), false)
                .filter(message -> "assistant".equals(message.path("role").asText()))
                .filter(message -> message.path("toolCalls").size() > 0)
                .findFirst()
                .orElseThrow();
        assertThat(assistantWithTools.path("toolCalls").size()).isGreaterThanOrEqualTo(3);
        assertThat(sessionStore.loadEntries(SessionKey.of(sessionId)).toString()).contains("tool-result");

        List<Long> ids = SseObservation.eventIds(events);
        assertThat(ids.size()).isGreaterThan(3);
        long after = ids.get(ids.size() / 2);
        ResponseEntity<String> replay = rest.getForEntity(
                "/api/v1/runs/{runId}/events?afterSequence={after}", String.class, runId, after);
        assertThat(replay.getStatusCode()).isEqualTo(HttpStatus.OK);
        List<Long> replayIds = SseObservation.eventIds(replay.getBody());
        assertThat(replayIds).isNotEmpty().allMatch(id -> id > after);
        assertThat(SseObservation.eventNames(replay.getBody()).getLast()).isEqualTo("run_completed");

        HttpHeaders lastEvent = new HttpHeaders();
        lastEvent.set("Last-Event-ID", Long.toString(after));
        ResponseEntity<String> headerReplay = rest.exchange(
                "/api/v1/runs/{runId}/events", HttpMethod.GET,
                new HttpEntity<>(lastEvent), String.class, runId);
        assertThat(SseObservation.eventIds(headerReplay.getBody())).isEqualTo(replayIds);

        int countBeforeRetry = detail.path("messages").size();
        JsonNode duplicate = postJson("/api/v1/sessions/{sessionId}/runs", runRequest, sessionId);
        assertThat(duplicate.path("runId").asText()).isEqualTo(runId);
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("messages").size())
                .isEqualTo(countBeforeRetry);

        assertThat(meterRegistry.find("ja.demo.model.duration").timers())
                .isNotEmpty();
        assertThat(StreamSupport.stream(meterRegistry.find("ja.demo.tool.duration").timers().spliterator(), false)
                .mapToLong(timer -> timer.count())
                .sum()).isGreaterThanOrEqualTo(3);
        assertThat(meterRegistry.find("ja.demo.model.tokens")
                .tags("provider", "demo", "api", "demo-sim", "category", "total")
                .counter()
                .count()).isPositive();
        assertThat(getJson("/api/v1/health").path("activeRuns").asInt()).isZero();
    }

    /** Verifies a real tip fork, inactive-branch retention, and append-only manual compaction. */
    @Test
    void treeBranchAndCompactionPreserveHistory() throws Exception {
        String sessionId = createSession(null);
        String firstRun = startRun(sessionId, "第一轮：我的代号是 青山", null).path("runId").asText();
        new SseObservation(port, firstRun).await();
        JsonNode firstDetail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        String firstTip = firstDetail.path("tipEntryId").asText();
        assertThat(firstDetail.path("title").asText()).contains("第一轮");

        String secondRun = startRun(sessionId, "第二轮：请保留旧分支", null).path("runId").asText();
        new SseObservation(port, secondRun).await();
        assertThat(getJson("/api/v1/sessions/{sessionId}/tree", sessionId).path("nodes").size())
                .isGreaterThan(2);

        JsonNode branched = postJson(
                "/api/v1/sessions/{sessionId}/branch",
                Map.of("targetEntryId", firstTip), sessionId);
        assertThat(branched.path("tipEntryId").asText()).isEqualTo(firstTip);
        String branchRun = startRun(sessionId, "分支新对话：建立新方向", null).path("runId").asText();
        new SseObservation(port, branchRun).await();

        JsonNode tree = getJson("/api/v1/sessions/{sessionId}/tree", sessionId);
        long childrenAtFork = StreamSupport.stream(tree.path("nodes").spliterator(), false)
                .filter(node -> firstTip.equals(node.path("parentId").asText()))
                .count();
        assertThat(childrenAtFork).isGreaterThanOrEqualTo(2);
        assertThat(tree.toString()).contains("第二轮", "分支新对话", "onActivePath");

        JsonNode compacted = postJson("/api/v1/sessions/{sessionId}/compact", Map.of(), sessionId);
        assertThat(compacted.path("compacted").asBoolean()).isTrue();
        assertThat(compacted.path("tokensBefore").asLong()).isPositive();
        assertThat(compacted.path("tokensAfter").asLong()).isGreaterThanOrEqualTo(0);
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("messages").toString())
                .contains("compaction");
        assertThat(getJson("/api/v1/sessions/{sessionId}/tree", sessionId).toString())
                .contains("第二轮", "分支新对话");
    }

    /** Verifies progressive updates, inner/outer queues, and busy protection during a real run. */
    @Test
    void longTaskAcceptsSteerAndFollowUpAndRejectsConcurrentMutation() throws Exception {
        String sessionId = createSession("long task steering");
        String runId = startRun(sessionId, "长任务 slow 演示打断", null).path("runId").asText();
        SseObservation observation = new SseObservation(port, runId);
        observation.awaitToolUpdate();

        HttpHeaders headers = new HttpHeaders();
        headers.set("X-Request-Id", "busy-test-123");
        ResponseEntity<JsonNode> busy = rest.exchange(
                "/api/v1/sessions/{sessionId}/runs", HttpMethod.POST,
                new HttpEntity<>(Map.of("text", "并发运行应被拒绝"), headers), JsonNode.class, sessionId);
        assertThat(busy.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);
        assertThat(busy.getBody().path("code").asText()).isEqualTo("A0409");
        assertThat(busy.getBody().path("requestId").asText()).isEqualTo("busy-test-123");
        assertThat(busy.getBody().path("retryable").asBoolean()).isTrue();

        ResponseEntity<JsonNode> deleteBusy = rest.exchange(
                "/api/v1/sessions/{sessionId}", HttpMethod.DELETE,
                HttpEntity.EMPTY, JsonNode.class, sessionId);
        assertThat(deleteBusy.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);

        JsonNode steer = postJson("/api/v1/runs/{runId}/steer",
                Map.of("text", "steer：请先验证再汇总"), runId);
        assertThat(steer.path("queued").asBoolean()).isTrue();
        assertThat(steer.path("mode").asText()).isEqualTo("steer");
        JsonNode followUp = postJson("/api/v1/runs/{runId}/follow-up",
                Map.of("text", "followUp：最终增加回收步骤"), runId);
        assertThat(followUp.path("queued").asBoolean()).isTrue();
        assertThat(followUp.path("mode").asText()).isEqualTo("followUp");

        String events = observation.await();
        assertThat(SseObservation.eventNames(events)).contains("tool_update", "run_completed");
        assertThat(SseObservation.eventNames(events).stream()
                .filter("tool_update"::equals)
                .count()).isGreaterThanOrEqualTo(2);
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("messages").toString())
                .contains("请先验证再汇总", "最终增加回收步骤", "batch_diagnostic_job");
    }

    /** Verifies cooperative abort through the real cancellable 2.5-second diagnostic tool. */
    @Test
    void longTaskCanBeAborted() throws Exception {
        String sessionId = createSession("long task abort");
        String runId = startRun(sessionId, "长任务 slow 演示打断", null).path("runId").asText();
        SseObservation observation = new SseObservation(port, runId);
        observation.awaitToolUpdate();

        JsonNode aborted = postJson("/api/v1/runs/{runId}/abort",
                Map.of("reason", "integration test"), runId);
        assertThat(aborted.path("aborted").asBoolean()).isTrue();
        String events = observation.await();
        assertThat(SseObservation.eventNames(events)).contains("run_failed");
        assertThat(SseObservation.eventNames(events).getLast()).isEqualTo("run_failed");
        assertThat(events).contains("CANCELLED");
        assertThat(getJson("/api/v1/health").path("activeRuns").asInt()).isZero();
    }

}
