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
 * Full offline Spring Boot integration coverage for the Ja 1.0 {@code /api/v1} workbench REST and
 * dual-cursor SSE contract.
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

    /** Verifies health, redaction, capabilities (incl. calculate & query_order), Skills, and probe. */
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
        assertThat(health.path("unknownOutcomeRuns").asInt()).isZero();

        JsonNode config = getJson("/api/v1/config");
        assertThat(config.path("mode").asText()).isEqualTo("demo");
        assertThat(config.path("provider").asText()).isEqualTo("demo");
        assertThat(config.path("api").asText()).isEqualTo("demo-sim");
        assertThat(config.path("hasApiKey").asBoolean()).isFalse();
        assertThat(config.path("apiKeyMask").asText()).isEmpty();

        JsonNode capabilities = getJson("/api/v1/capabilities");
        List<String> toolNames = new ArrayList<>();
        capabilities.path("tools").forEach(tool -> toolNames.add(tool.path("name").asText()));
        assertThat(toolNames).contains(
                "system_time", "server_metrics", "calculate", "knowledge_search",
                "query_order", "check_inventory", "refund_order",
                "batch_diagnostic_job", "read_skill");
        assertThat(capabilities.path("skills").size()).isEqualTo(2);
        assertThat(capabilities.path("skills").toString())
                .contains("incident-triage", "java-backend-review");
        assertThat(capabilities.path("outputContracts").toString())
                .contains("order-analysis", "incident-report", "code-review");

        assertThat(getJson("/api/v1/skills/incident-triage").path("body").asText())
                .contains("指标采集", "根因定位");
        assertThat(getJson("/api/v1/skills/java-backend-review").path("body").asText())
                .contains("DDD", "Spring Boot 3.5", "ProblemDetail");

        JsonNode probe = postJson("/api/v1/config/test", Map.of());
        assertThat(probe.path("ok").asBoolean()).isTrue();
        assertThat(probe.path("error").isNull()).isTrue();
    }

    /** Verifies write-only keys, source reporting, safe errors, and history across runtime swaps. */
    @Test
    void configurationMasksKeysAndPreservesDurableHistory() throws Exception {
        String sessionId = createSession("config history");
        String runId = startRun(sessionId, "配置切换前的历史", "general-assistant", null)
                .path("runId").asText();
        new SseObservation(port, sessionId, runId).await();
        JsonNode beforeSwitch = getJson("/api/v1/sessions/{sessionId}", sessionId);
        int messageCount = beforeSwitch.path("messages").size();
        assertThat(messageCount).isGreaterThan(0);

        Map<String, Object> live = new HashMap<>();
        live.put("mode", "live");
        live.put("provider", "magpie");
        live.put("api", "openai-completions");
        live.put("model", "auto/deepseek-v4.1-flash");
        live.put("endpoint", "http://127.0.0.1:3425/v1");
        live.put("apiKey", TEST_KEY);
        JsonNode updated = putJson("/api/v1/config", live);
        assertThat(updated.path("mode").asText()).isEqualTo("live");
        assertThat(updated.path("hasApiKey").asBoolean()).isTrue();
        assertThat(updated.path("apiKeyMask").asText()).isEqualTo("sk-****");
        assertThat(updated.has("apiKey")).isFalse();
        assertThat(updated.toString()).doesNotContain(TEST_KEY);
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("messages").size())
                .isEqualTo(messageCount);
        assertThat(sessionStore.readTree(SessionKey.of(sessionId)).allEntries()).isNotEmpty();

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
        assertThat(error.getBody().toString()).doesNotContain(TEST_KEY, "stackTrace");
    }

    /** Covers create, list, rename, detail, validation, delete, and RFC 7807 missing-session errors. */
    @Test
    void sessionCrudAndProblemDetailContract() {
        JsonNode created = postJson("/api/v1/sessions", Map.of("title", "before"));
        String sessionId = created.path("sessionId").asText();
        assertThat(sessionId).isNotBlank();
        assertThat(created.path("title").asText()).isEqualTo("before");
        assertThat(created.path("version").asLong()).isZero();
        assertThat(getJson("/api/v1/sessions").toString()).contains(sessionId);

        JsonNode renamed = rest.exchange(
                        "/api/v1/sessions/{sessionId}", HttpMethod.PATCH,
                        new HttpEntity<>(Map.of("title", "after")), JsonNode.class, sessionId)
                .getBody();
        assertThat(renamed.path("title").asText()).isEqualTo("after");

        ResponseEntity<JsonNode> invalid = rest.exchange(
                "/api/v1/sessions/{sessionId}", HttpMethod.PATCH,
                new HttpEntity<>(Map.of("title", " ")), JsonNode.class, sessionId);
        assertThat(invalid.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);

        ResponseEntity<JsonNode> deleted = rest.exchange(
                "/api/v1/sessions/{sessionId}", HttpMethod.DELETE,
                HttpEntity.EMPTY, JsonNode.class, sessionId);
        assertThat(deleted.getStatusCode()).isEqualTo(HttpStatus.NO_CONTENT);
        ResponseEntity<JsonNode> missing = rest.getForEntity(
                "/api/v1/sessions/{sessionId}", JsonNode.class, sessionId);
        assertThat(missing.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
        assertThat(missing.getBody().path("code").asText()).isEqualTo("A0404");
    }

    /** Verifies real dual-cursor SSE framing, parallel tool execution, replay, and idempotency. */
    @Test
    void incidentRunStreamsParallelToolsAndSupportsReplay() throws Exception {
        String sessionId = createSession("incident demo");
        String operationKey = "incident-" + UUID.randomUUID();
        Map<String, Object> runRequest = new HashMap<>();
        runRequest.put("text", "排查指标并给出修复建议");
        runRequest.put("profileId", "general-assistant");
        runRequest.put("operationKey", operationKey);
        JsonNode accepted = postJson("/api/v1/sessions/{sessionId}/runs", runRequest, sessionId);
        String runId = accepted.path("runId").asText();
        assertThat(accepted.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(accepted.path("profileId").asText()).isEqualTo("general-assistant");

        String events = new SseObservation(port, sessionId, runId).await();
        List<String> names = SseObservation.eventNames(events);
        assertThat(names).contains("run.started", "tool.execution_start", "tool.execution_end", "run.completed");
        assertThat(events).contains("server_metrics", "system_time", "read_skill", "incident-triage");

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("messages").toString())
                .contains("server_metrics", "system_time", "read_skill", "诊断报告");

        List<String> ids = SseObservation.eventIds(events);
        assertThat(ids).isNotEmpty();
        HttpHeaders lastEvent = new HttpHeaders();
        lastEvent.set("Last-Event-ID", ids.getFirst());
        ResponseEntity<String> replay = rest.exchange(
                "/api/v1/sessions/{sid}/runs/{rid}/events",
                HttpMethod.GET,
                new HttpEntity<>(lastEvent),
                String.class,
                sessionId,
                runId);
        assertThat(replay.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(SseObservation.eventNames(replay.getBody())).contains("run.completed");

        JsonNode duplicate = postJson("/api/v1/sessions/{sessionId}/runs", runRequest, sessionId);
        assertThat(duplicate.path("runId").asText()).isEqualTo(runId);

        assertThat(meterRegistry.find("ja.demo.model.duration").timers()).isNotEmpty();
        assertThat(getJson("/api/v1/health").path("activeRuns").asInt()).isZero();
    }

    /** Verifies a real tip fork, inactive-branch retention, and append-only manual compaction. */
    @Test
    void treeBranchAndCompactionPreserveHistory() throws Exception {
        String sessionId = createSession(null);
        String firstRun = startRun(
                sessionId,
                "第一轮：我的代号是 青山。以下是需要记录的详细架构背景与决策清单："
                        + "订单域采用事务性发件箱模式保障消息最终一致，库存扣减与结算账本分离部署，"
                        .repeat(12),
                "general-assistant",
                null).path("runId").asText();
        new SseObservation(port, sessionId, firstRun).await();
        JsonNode firstDetail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        String firstTip = firstDetail.path("tipEntryId").asText();

        String secondRun = startRun(sessionId, "第二轮：请保留旧分支", "general-assistant", null)
                .path("runId").asText();
        new SseObservation(port, sessionId, secondRun).await();

        JsonNode branched = postJson(
                "/api/v1/sessions/{sessionId}/branch",
                Map.of("targetEntryId", firstTip), sessionId);
        assertThat(branched.path("tipEntryId").asText()).isEqualTo(firstTip);
        String branchRun = startRun(sessionId, "分支新对话：建立新方向", "general-assistant", null)
                .path("runId").asText();
        new SseObservation(port, sessionId, branchRun).await();

        JsonNode tree = getJson("/api/v1/sessions/{sessionId}/tree", sessionId);
        long childrenAtFork = StreamSupport.stream(tree.path("nodes").spliterator(), false)
                .filter(node -> firstTip.equals(node.path("parentId").asText()))
                .count();
        assertThat(childrenAtFork).isGreaterThanOrEqualTo(2);

        JsonNode compacted = postJson("/api/v1/sessions/{sessionId}/compact", Map.of(), sessionId);
        assertThat(compacted.path("compacted").asBoolean()).isTrue();
        assertThat(compacted.path("tokensBefore").asLong()).isPositive();
        assertThat(compacted.path("reason").asText()).isEqualTo("APPLIED");
        assertThat(compacted.path("trigger").asText()).isEqualTo("MANUAL");
    }

    /** Verifies progressive updates, unified commands (STEER/FOLLOW_UP), and busy protection. */
    @Test
    void longTaskAcceptsSteerAndFollowUpCommandsAndRejectsConcurrentMutation() throws Exception {
        String sessionId = createSession("long task steering");
        String runId = startRun(sessionId, "长任务 slow 演示打断", "general-assistant", null)
                .path("runId").asText();
        SseObservation observation = new SseObservation(port, sessionId, runId);
        observation.awaitToolUpdate();

        ResponseEntity<JsonNode> busy = rest.exchange(
                "/api/v1/sessions/{sessionId}/runs", HttpMethod.POST,
                new HttpEntity<>(Map.of("text", "并发运行应被拒绝", "profileId", "general-assistant")),
                JsonNode.class, sessionId);
        assertThat(busy.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);

        ResponseEntity<JsonNode> deleteBusy = rest.exchange(
                "/api/v1/sessions/{sessionId}", HttpMethod.DELETE,
                HttpEntity.EMPTY, JsonNode.class, sessionId);
        assertThat(deleteBusy.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);

        JsonNode steer = postJson("/api/v1/sessions/{sid}/runs/{rid}/commands",
                Map.of("type", "STEER", "text", "steer：请先验证再汇总"), sessionId, runId);
        assertThat(steer.path("accepted").asBoolean()).isTrue();
        JsonNode followUp = postJson("/api/v1/sessions/{sid}/runs/{rid}/commands",
                Map.of("type", "FOLLOW_UP", "text", "followUp：最终增加回收步骤"), sessionId, runId);
        assertThat(followUp.path("accepted").asBoolean()).isTrue();

        String events = observation.await();
        assertThat(SseObservation.eventNames(events)).contains("tool.execution_update", "run.completed");
        assertThat(getJson("/api/v1/sessions/{sessionId}", sessionId).path("messages").toString())
                .contains("请先验证再汇总", "最终增加回收步骤", "batch_diagnostic_job");
    }

    /** Verifies cooperative cancellation through {@code POST .../commands} with {@code CANCEL}. */
    @Test
    void longTaskCanBeCancelledViaUnifiedCommandEndpoint() throws Exception {
        String sessionId = createSession("long task cancel");
        String runId = startRun(sessionId, "长任务 slow 演示打断", "general-assistant", null)
                .path("runId").asText();
        SseObservation observation = new SseObservation(port, sessionId, runId);
        observation.awaitToolUpdate();

        JsonNode cancelled = postJson("/api/v1/sessions/{sid}/runs/{rid}/commands",
                Map.of("type", "CANCEL", "reason", "integration test"), sessionId, runId);
        assertThat(cancelled.path("accepted").asBoolean()).isTrue();
        String events = observation.await();
        assertThat(SseObservation.eventNames(events)).contains("run.failed");
        assertThat(getJson("/api/v1/health").path("activeRuns").asInt()).isZero();
    }
}
