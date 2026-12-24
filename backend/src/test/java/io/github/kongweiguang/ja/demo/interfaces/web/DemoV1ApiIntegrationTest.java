/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.AgentRuntime;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;

/**
 * End-to-end Ja 1.0 {@code /api/v1} contract test covering profiles, diagnostics, MCP catalog,
 * observability summary, idempotent runs, {@code ask_user} + {@code APPROVAL} suspensions,
 * child-run lifecycle, {@code OUTCOME_UNKNOWN} drill reconciliation against {@link DemoRefundLedger},
 * and server-side tenant isolation.
 *
 * @author kongweiguang
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class DemoV1ApiIntegrationTest {
    private static final ObjectMapper SSE_JSON = new ObjectMapper();

    @LocalServerPort
    private int port;

    @Autowired
    private TestRestTemplate rest;

    @Autowired
    private DemoRefundLedger refundLedger;

    @Autowired
    private EventDelivery eventDelivery;

    @Autowired
    private DemoRuntimeManager runtimeManager;

    @BeforeEach
    void resetDemoState() {
        refundLedger.clear();
        ResponseEntity<JsonNode> response = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of("mode", "demo", "clearApiKey", true)),
                JsonNode.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
    }

    /** Verifies profiles, runtime diagnostics, MCP list, and observability summary endpoints. */
    @Test
    void profilesDiagnosticsMcpAndObservabilityMatchFrozenContract() {
        JsonNode profiles = rest.getForObject("/api/v1/profiles", JsonNode.class);
        assertThat(profiles).isNotNull();
        assertThat(profiles.size()).isGreaterThanOrEqualTo(3);
        assertThat(profiles.toString()).contains("order-assistant", "risk-reviewer", "general-assistant");
        assertThat(profiles.toString()).contains("order-analysis", "calculate", "query_order");

        JsonNode diagnostics = rest.getForObject("/api/v1/runtime/diagnostics", JsonNode.class);
        assertThat(diagnostics).isNotNull();
        assertThat(diagnostics.path("storeKind").asText()).isEqualTo("jdbc");
        assertThat(diagnostics.has("validationIssues")).isTrue();
        assertThat(diagnostics.has("storeCapabilities")).isTrue();

        JsonNode mcp = rest.getForObject("/api/v1/mcp/servers", JsonNode.class);
        assertThat(mcp).isNotNull();
        assertThat(mcp.isArray()).isTrue();

        JsonNode summary = rest.getForObject("/api/v1/observability/summary", JsonNode.class);
        assertThat(summary).isNotNull();
        assertThat(summary.path("available").asBoolean()).isTrue();
        assertThat(summary.has("unknownOutcomeRuns")).isTrue();
        assertThat(summary.has("totalEstimatedCost")).isTrue();
    }

    /** P1-07: PUT /config returns config, credential status, and capabilities atomically. */
    @Test
    void putConfigReturnsConfigCredentialStatusAndCapabilitiesFromOneSnapshot() {
        Map<String, Object> body = new HashMap<>();
        body.put("mode", "live");
        body.put("provider", "custom-gateway");
        body.put("api", "openai-completions");
        body.put("model", "gpt-4o");
        body.put("endpoint", "https://gateway.example.com/v1");
        body.put("apiKey", "sk-atomic-snapshot-key");

        ResponseEntity<JsonNode> response = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(body),
                JsonNode.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        JsonNode snapshot = response.getBody();
        assertThat(snapshot).isNotNull();
        assertThat(snapshot.path("mode").asText()).isEqualTo("live");
        assertThat(snapshot.path("provider").asText()).isEqualTo("custom-gateway");
        assertThat(snapshot.path("model").asText()).isEqualTo("gpt-4o");
        assertThat(snapshot.path("hasApiKey").asBoolean()).isTrue();
        assertThat(snapshot.path("apiKeySource").asText()).isEqualTo("manual");
        assertThat(snapshot.path("apiKeyMask").asText()).isEqualTo("sk-****");
        assertThat(snapshot.path("modelCapabilities").path("tools").asBoolean()).isTrue();
        assertThat(snapshot.path("modelCapabilities").path("nativeJsonSchema").asBoolean()).isFalse();
        assertThat(snapshot.path("modelCapabilities").path("inputModalities").toString())
                .contains("TEXT")
                .doesNotContain("IMAGE");
        assertThat(snapshot.toString()).doesNotContain("sk-atomic-snapshot-key");

        // GET immediately afterwards agrees with the atomic snapshot contract.
        JsonNode current = rest.getForObject("/api/v1/config", JsonNode.class);
        assertThat(current.path("provider").asText()).isEqualTo("custom-gateway");
        assertThat(current.path("apiKeySource").asText()).isEqualTo("manual");
        assertThat(current.path("modelCapabilities").path("nativeJsonSchema").asBoolean()).isFalse();
    }

    /** Verifies idempotent run creation and spoofed tenant/operator header isolation. */
    @Test
    void idempotentRunsAndSpoofedHeaderIsolationWork() throws Exception {
        String sessionId = createSession("isolation-check");
        String opKey = "idem-" + UUID.randomUUID();
        Map<String, Object> body = Map.of(
                "text", "你好",
                "profileId", "general-assistant",
                "operationKey", opKey);

        ResponseEntity<JsonNode> first = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs", body, JsonNode.class, sessionId);
        assertThat(first.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String runId = first.getBody().path("runId").asText();
        assertThat(first.getBody().path("operationKey").asText()).isEqualTo(opKey);
        assertThat(first.getBody().path("cursor").asLong(-1L)).isZero();

        ResponseEntity<JsonNode> replay = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs", body, JsonNode.class, sessionId);
        assertThat(replay.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        assertThat(replay.getBody().path("runId").asText()).isEqualTo(runId);

        // Spoofed operator headers are ignored in default single-operator mode.
        HttpHeaders spoofed = new HttpHeaders();
        spoofed.set("X-Ja-Operator", "attacker");
        spoofed.set("X-Tenant-Id", "other-tenant");
        ResponseEntity<JsonNode> read = rest.exchange(
                "/api/v1/sessions/{sid}/runs/{rid}",
                HttpMethod.GET,
                new HttpEntity<>(spoofed),
                JsonNode.class,
                sessionId,
                runId);
        assertThat(read.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(read.getBody().path("runId").asText()).isEqualTo(runId);

        awaitRunState(sessionId, runId, "COMPLETED");
    }

    /**
     * Drives the full flagship order-refund flow with {@code drillOutcomeUnknown: true}:
     * {@code INPUT} ({@code ask_user}) -> stale-revision {@code 409} -> {@code risk-reviewer} child ->
     * {@code APPROVAL} -> {@code OUTCOME_UNKNOWN} with real ledger voucher ->
     * {@code CONFIRM_SUCCEEDED} -> {@code COMPLETED} with exactly ONE row in {@link DemoRefundLedger}.
     */
    @Test
    void flagshipOutcomeUnknownDrillReconcilesWithSingleLedgerRow() throws Exception {
        String sessionId = createSession("flagship-drill");
        Map<String, Object> runReq = new HashMap<>();
        runReq.put("text", "订单退款分析 ORD-20261221-1024");
        runReq.put("profileId", "order-assistant");
        runReq.put("outputContractId", "order-analysis");
        runReq.put("operationKey", "flagship-" + UUID.randomUUID());
        runReq.put("drillOutcomeUnknown", true);

        ResponseEntity<JsonNode> accepted = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs", runReq, JsonNode.class, sessionId);
        assertThat(accepted.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String runId = accepted.getBody().path("runId").asText();

        // 1. Wait for ask_user (INPUT) suspension.
        JsonNode inputBatch = awaitSuspensionKind(sessionId, runId, "INPUT");
        String inputItemId = inputBatch.path("items").get(0).path("itemId").asText();
        String inputBatchId = inputBatch.path("batchId").asText();
        long inputRevision = inputBatch.path("revision").asLong();

        // 2. Stale expectedRevision must fail with 409 Conflict.
        ResponseEntity<JsonNode> conflict = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/suspension/items/{iid}",
                Map.of(
                        "batchId", inputBatchId,
                        "expectedRevision", inputRevision + 10,
                        "operationKey", "stale-" + UUID.randomUUID(),
                        "values", Map.of("refundReason", "破损")),
                JsonNode.class,
                sessionId, runId, inputItemId);
        assertThat(conflict.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);

        // 3. Submit valid INPUT answer.
        ResponseEntity<JsonNode> inputSubmit = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/suspension/items/{iid}",
                Map.of(
                        "batchId", inputBatchId,
                        "expectedRevision", inputRevision,
                        "operationKey", "input-" + UUID.randomUUID(),
                        "values", Map.of("refundReason", "商品破损", "refundMethod", "ORIGINAL_PAYMENT")),
                JsonNode.class,
                sessionId, runId, inputItemId);
        assertThat(inputSubmit.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        assertThat(inputSubmit.getBody().path("becameReady").asBoolean()).isTrue();

        // 4. Wait for APPROVAL suspension on refund_order (after risk-reviewer finishes).
        JsonNode approvalBatch = awaitSuspensionKind(sessionId, runId, "APPROVAL");
        assertThat(refundLedger.totalCount()).isZero();
        String approvalItemId = approvalBatch.path("items").get(0).path("itemId").asText();
        String approvalBatchId = approvalBatch.path("batchId").asText();
        long approvalRevision = approvalBatch.path("revision").asLong();

        ResponseEntity<JsonNode> approveSubmit = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/suspension/items/{iid}",
                Map.of(
                        "batchId", approvalBatchId,
                        "expectedRevision", approvalRevision,
                        "operationKey", "approve-" + UUID.randomUUID(),
                        "decision", "APPROVE",
                        "reason", "verified"),
                JsonNode.class,
                sessionId, runId, approvalItemId);
        assertThat(approveSubmit.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);

        // 5. Wait for OUTCOME_UNKNOWN with real committed ledger voucher.
        JsonNode unknownSnapshot = awaitRunState(sessionId, runId, "OUTCOME_UNKNOWN");
        assertThat(unknownSnapshot.path("state").asText()).isEqualTo("OUTCOME_UNKNOWN");
        assertThat(refundLedger.totalCount()).isEqualTo(1);

        JsonNode outcomes = rest.getForObject(
                "/api/v1/sessions/{sid}/runs/{rid}/outcomes", JsonNode.class, sessionId, runId);
        assertThat(outcomes).hasSize(1);
        JsonNode outcome = outcomes.get(0);
        assertThat(outcome.path("ledgerRecord").path("refundId").asText()).startsWith("RF-");
        assertThat(outcome.path("ledgerRecord").path("amount").asText()).isEqualTo("128.00");

        // 6. Reconcile via CONFIRM_SUCCEEDED — must NOT double-refund.
        ResponseEntity<JsonNode> resolved = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/outcomes/{intentId}",
                Map.of(
                        "batchId", outcome.path("batchId").asText(),
                        "callIndex", outcome.path("callIndex").asInt(),
                        "expectedRevision", outcome.path("revision").asLong(),
                        "disposition", "CONFIRM_SUCCEEDED",
                        "reason", "Voucher confirmed in DemoRefundLedger",
                        "operationKey", "resolve-" + UUID.randomUUID()),
                JsonNode.class,
                sessionId, runId, outcome.path("intentId").asText());
        assertThat(resolved.getStatusCode()).isEqualTo(HttpStatus.OK);

        JsonNode completed = awaitRunState(sessionId, runId, "COMPLETED");
        assertThat(completed.path("state").asText()).isEqualTo("COMPLETED");
        assertThat(refundLedger.totalCount()).isEqualTo(1);

        ResponseEntity<JsonNode> output = rest.getForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/output", JsonNode.class, sessionId, runId);
        assertThat(output.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(output.getBody().path("contractId").asText()).isEqualTo("order-analysis");
    }

    /**
     * Drives the full {@code OUTCOME_UNKNOWN} -> {@code TERMINATE_RUN} lifecycle over HTTP:
     * verifies the run transitions to {@code FAILED}, duplicate {@code TERMINATE_RUN} with the same
     * {@code operationKey} replays cleanly, a different resolution on the terminal run is rejected
     * with HTTP 409, and a follow-up run on the same session succeeds immediately.
     */
    @Test
    void outcomeUnknownTerminateRunCompletesRunReplaysAndFreesSession() throws Exception {
        String sessionId = createSession("terminate-run-drill");
        Map<String, Object> runReq = new HashMap<>();
        runReq.put("text", "订单退款分析 ORD-20261221-1024");
        runReq.put("profileId", "order-assistant");
        runReq.put("outputContractId", "order-analysis");
        runReq.put("operationKey", "term-drill-" + UUID.randomUUID());
        runReq.put("drillOutcomeUnknown", true);

        ResponseEntity<JsonNode> accepted = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs", runReq, JsonNode.class, sessionId);
        assertThat(accepted.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String runId = accepted.getBody().path("runId").asText();

        // 1. Answer ask_user (INPUT).
        JsonNode inputBatch = awaitSuspensionKind(sessionId, runId, "INPUT");
        ResponseEntity<JsonNode> inputSubmit = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/suspension/items/{iid}",
                Map.of(
                        "batchId", inputBatch.path("batchId").asText(),
                        "expectedRevision", inputBatch.path("revision").asLong(),
                        "operationKey", "term-input-" + UUID.randomUUID(),
                        "values", Map.of("refundReason", "商品破损", "refundMethod", "ORIGINAL_PAYMENT")),
                JsonNode.class,
                sessionId, runId, inputBatch.path("items").get(0).path("itemId").asText());
        assertThat(inputSubmit.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);

        // 2. Approve refund_order to trigger ToolOutcomeUnknownException drill.
        JsonNode approvalBatch = awaitSuspensionKind(sessionId, runId, "APPROVAL");
        assertThat(refundLedger.totalCount()).isZero();
        ResponseEntity<JsonNode> approveSubmit = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/suspension/items/{iid}",
                Map.of(
                        "batchId", approvalBatch.path("batchId").asText(),
                        "expectedRevision", approvalBatch.path("revision").asLong(),
                        "operationKey", "term-approve-" + UUID.randomUUID(),
                        "decision", "APPROVE",
                        "reason", "verified"),
                JsonNode.class,
                sessionId, runId, approvalBatch.path("items").get(0).path("itemId").asText());
        assertThat(approveSubmit.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);

        // 3. Wait for OUTCOME_UNKNOWN with real committed ledger voucher.
        awaitRunState(sessionId, runId, "OUTCOME_UNKNOWN");
        assertThat(refundLedger.totalCount()).isEqualTo(1);
        JsonNode outcomes = rest.getForObject(
                "/api/v1/sessions/{sid}/runs/{rid}/outcomes", JsonNode.class, sessionId, runId);
        assertThat(outcomes).hasSize(1);
        JsonNode outcome = outcomes.get(0);
        String intentId = outcome.path("intentId").asText();
        String batchId = outcome.path("batchId").asText();
        int callIndex = outcome.path("callIndex").asInt();
        long revision = outcome.path("revision").asLong();

        // 4. Submit TERMINATE_RUN and verify terminal FAILED state.
        String terminateOpKey = "term-resolve-" + UUID.randomUUID();
        Map<String, Object> terminateBody = Map.of(
                "batchId", batchId,
                "callIndex", callIndex,
                "expectedRevision", revision,
                "disposition", "TERMINATE_RUN",
                "reason", "Operator terminated ambiguous refund run",
                "operationKey", terminateOpKey);
        ResponseEntity<JsonNode> terminated = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/outcomes/{intentId}",
                terminateBody, JsonNode.class, sessionId, runId, intentId);
        assertThat(terminated.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(terminated.getBody().path("state").asText()).isEqualTo("FAILED");
        JsonNode failedSnapshot = awaitRunState(sessionId, runId, "FAILED");
        assertThat(failedSnapshot.path("state").asText()).isEqualTo("FAILED");

        // 5. Duplicate TERMINATE_RUN with the same operationKey must replay cleanly.
        ResponseEntity<JsonNode> replayed = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/outcomes/{intentId}",
                terminateBody, JsonNode.class, sessionId, runId, intentId);
        assertThat(replayed.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(replayed.getBody().path("state").asText()).isEqualTo("FAILED");

        // 6. Different resolution on the already-terminated run must be rejected with 409 Conflict.
        ResponseEntity<JsonNode> invalid = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/outcomes/{intentId}",
                Map.of(
                        "batchId", batchId,
                        "callIndex", callIndex,
                        "expectedRevision", failedSnapshot.path("revision").asLong(),
                        "disposition", "CONFIRM_SUCCEEDED",
                        "reason", "Late conflicting resolution",
                        "operationKey", "term-conflict-" + UUID.randomUUID()),
                JsonNode.class, sessionId, runId, intentId);
        assertThat(invalid.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);

        // 7. A new run on the SAME session must succeed immediately.
        ResponseEntity<JsonNode> nextRun = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs",
                Map.of(
                        "text", "你好",
                        "profileId", "general-assistant",
                        "operationKey", "post-term-" + UUID.randomUUID()),
                JsonNode.class, sessionId);
        assertThat(nextRun.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String nextRunId = nextRun.getBody().path("runId").asText();
        JsonNode nextCompleted = awaitRunState(sessionId, nextRunId, "COMPLETED");
        assertThat(nextCompleted.path("state").asText()).isEqualTo("COMPLETED");
    }

    /** Verifies run-bound commands against a sealed run map to HTTP 409 and never surface later. */
    @Test
    void staleRunCommandsReturnConflictAndDoNotReachSubsequentRun() throws Exception {
        String sessionId = createSession("stale-command-boundary");
        ResponseEntity<JsonNode> acceptedA = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs",
                Map.of("text", "run A", "profileId", "general-assistant",
                        "operationKey", "boundary-a-" + UUID.randomUUID()),
                JsonNode.class, sessionId);
        String runA = acceptedA.getBody().path("runId").asText();
        awaitRunState(sessionId, runA, "COMPLETED");

        ResponseEntity<JsonNode> acceptedB = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs",
                Map.of("text", "run B", "profileId", "general-assistant",
                        "operationKey", "boundary-b-" + UUID.randomUUID()),
                JsonNode.class, sessionId);
        String runB = acceptedB.getBody().path("runId").asText();
        awaitRunState(sessionId, runB, "COMPLETED");

        for (String type : List.of("STEER", "FOLLOW_UP")) {
            String text = "late " + type + " from run A";
            ResponseEntity<JsonNode> rejected = rest.postForEntity(
                    "/api/v1/sessions/{sid}/runs/{rid}/commands",
                    Map.of("type", type, "text", text, "operationKey", "late-" + type + "-" + UUID.randomUUID()),
                    JsonNode.class, sessionId, runA);
            assertThat(rejected.getStatusCode()).isEqualTo(HttpStatus.CONFLICT);
        }

        ResponseEntity<JsonNode> acceptedC = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs",
                Map.of("text", "run C", "profileId", "general-assistant",
                        "operationKey", "boundary-c-" + UUID.randomUUID()),
                JsonNode.class, sessionId);
        String runC = acceptedC.getBody().path("runId").asText();
        awaitRunState(sessionId, runC, "COMPLETED");
        JsonNode detail = rest.getForObject("/api/v1/sessions/{sid}", JsonNode.class, sessionId);
        assertThat(detail.toString())
                .doesNotContain("late STEER from run A")
                .doesNotContain("late FOLLOW_UP from run A");
    }

    /** Verifies child-run spawn, wait, list, and cancel REST endpoints. */
    @Test
    void childRunRestEndpointsSpawnWaitListAndCancel() throws Exception {
        String sessionId = createSession("child-api");
        ResponseEntity<JsonNode> parentRes = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs",
                Map.of("text", "你好", "profileId", "general-assistant"),
                JsonNode.class,
                sessionId);
        String parentRunId = parentRes.getBody().path("runId").asText();
        awaitRunState(sessionId, parentRunId, "COMPLETED");

        ResponseEntity<JsonNode> spawned = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/children",
                Map.of("task", "检查风险", "profileId", "risk-reviewer", "backgroundSummary", "api test"),
                JsonNode.class,
                sessionId, parentRunId);
        assertThat(spawned.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String childRunId = spawned.getBody().path("childRunId").asText();
        assertThat(spawned.getBody().path("profileId").asText()).isEqualTo("risk-reviewer");

        JsonNode waited = rest.postForObject(
                "/api/v1/sessions/{sid}/runs/{rid}/children/wait",
                Map.of("childRunIds", List.of(childRunId), "requireAll", true, "timeoutSeconds", 15),
                JsonNode.class,
                sessionId, parentRunId);
        assertThat(waited.path("timedOut").asBoolean()).isFalse();
        assertThat(waited.path("outcomes").size()).isEqualTo(1);

        JsonNode children = rest.getForObject(
                "/api/v1/sessions/{sid}/runs/{rid}/children", JsonNode.class, sessionId, parentRunId);
        assertThat(children.toString()).contains(childRunId);
        assertThat(children.get(0).path("summary").asText()).isNotBlank();
        String childSessionId = children.get(0).path("childSessionId").asText();

        // P2-03: Child session is excluded from top-level session list, yet directly readable.
        JsonNode sessionList = rest.getForObject("/api/v1/sessions", JsonNode.class);
        assertThat(sessionList.toString()).contains(sessionId).doesNotContain(childSessionId);
        ResponseEntity<JsonNode> childDetail = rest.getForEntity(
                "/api/v1/sessions/{sid}", JsonNode.class, childSessionId);
        assertThat(childDetail.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(childDetail.getBody().path("sessionId").asText()).isEqualTo(childSessionId);

        // P2-05: Parent SessionDetail exposes both latestRunId and eligibleParentRunId.
        JsonNode parentDetail = rest.getForObject("/api/v1/sessions/{sid}", JsonNode.class, sessionId);
        assertThat(parentDetail.path("latestRunId").asText()).isEqualTo(parentRunId);
        assertThat(parentDetail.path("eligibleParentRunId").asText()).isEqualTo(parentRunId);

        ResponseEntity<JsonNode> cancel = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs/{rid}/children/{cid}/cancel",
                Map.of("reason", "already done check"),
                JsonNode.class,
                sessionId, parentRunId, childRunId);
        assertThat(cancel.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
    }

    /**
     * Verifies P1-08: a single authoritative {@link EventDelivery#streamEpoch()} is shared across
     * the initial runtime, hot-swapped runtimes, {@code X-Ja-Stream-Epoch} HTTP headers, live SSE
     * frames, replayed SSE frames, and reconnected SSE requests.
     */
    @Test
    void sseHeaderReplayLiveAndReconnectShareSingleStreamEpoch() throws Exception {
        long expectedEpoch = eventDelivery.streamEpoch();
        String expectedEpochText = String.valueOf(expectedEpoch);

        AgentRuntime initialRuntime = runtimeManager.currentRuntime();
        assertThat(initialRuntime.streamEpoch()).isEqualTo(expectedEpoch);

        // Trigger a config hot-swap and confirm the new runtime generation keeps the same epoch.
        ResponseEntity<JsonNode> swapped = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of("mode", "demo", "clearApiKey", true)),
                JsonNode.class);
        assertThat(swapped.getStatusCode()).isEqualTo(HttpStatus.OK);
        AgentRuntime swappedRuntime = runtimeManager.currentRuntime();
        assertThat(swappedRuntime).isNotSameAs(initialRuntime);
        assertThat(swappedRuntime.streamEpoch()).isEqualTo(expectedEpoch);

        String sessionId = createSession("stream-epoch-check");
        ResponseEntity<JsonNode> accepted = rest.postForEntity(
                "/api/v1/sessions/{sid}/runs",
                Map.of(
                        "text", "排查指标并给出修复建议",
                        "profileId", "general-assistant",
                        "operationKey", "epoch-" + UUID.randomUUID()),
                JsonNode.class,
                sessionId);
        assertThat(accepted.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String runId = accepted.getBody().path("runId").asText();
        assertThat(accepted.getBody().path("streamEpoch").asText()).isEqualTo(expectedEpochText);

        // First connection observes the real SSE response header and live/replay frames.
        SseCapture first = readSseStream(sessionId, runId, null);
        assertThat(first.streamEpochHeader()).isEqualTo(expectedEpochText);
        assertThat(first.frames()).isNotEmpty();
        assertAllFramesUseEpoch(first.frames(), expectedEpoch);
        assertThat(first.frames().stream().map(SseFrame::deliveryMode)).containsAnyOf("LIVE", "REPLAY");
        assertThat(first.frames().stream().map(SseFrame::eventName)).contains("run.completed");

        // Reconnect from the first event id: server replays subsequent milestones with same epoch.
        String reconnectCursor = first.frames().getFirst().id();
        assertThat(reconnectCursor).isNotBlank();
        SseCapture reconnect = readSseStream(sessionId, runId, reconnectCursor);
        assertThat(reconnect.streamEpochHeader()).isEqualTo(expectedEpochText);
        assertThat(reconnect.frames()).isNotEmpty();
        assertAllFramesUseEpoch(reconnect.frames(), expectedEpoch);
        assertThat(reconnect.frames().stream().map(SseFrame::deliveryMode)).contains("REPLAY");
        assertThat(reconnect.frames().stream().map(SseFrame::eventName)).contains("run.completed");
    }

    /**
     * Verifies the full ANONYMOUS <-> API_KEY lifecycle over REST, rejection of illegal
     * combinations, manual secret clearing on entering ANONYMOUS/demo, keyless MockWebServer
     * probing without Authorization header, POST /config/validate side-effect safety, and
     * Actuator health staying UP after runtime hot-swaps.
     */
    @Test
    void anonymousModeLifecycleValidatePreviewAndActuatorHealthAcrossHotSwap() throws Exception {
        // 1. Seed a manual key on a live route.
        Map<String, Object> apiKeyBody = new HashMap<>();
        apiKeyBody.put("mode", "live");
        apiKeyBody.put("provider", "custom-gateway");
        apiKeyBody.put("api", "openai-completions");
        apiKeyBody.put("model", "gpt-4o-mini");
        apiKeyBody.put("endpoint", "https://gateway.example.com/v1");
        apiKeyBody.put("authenticationMode", "API_KEY");
        apiKeyBody.put("apiKey", "sk-secret-to-clear");
        ResponseEntity<JsonNode> seeded = rest.exchange(
                "/api/v1/config", HttpMethod.PUT, new HttpEntity<>(apiKeyBody), JsonNode.class);
        assertThat(seeded.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(seeded.getBody().path("authenticationMode").asText()).isEqualTo("API_KEY");
        assertThat(seeded.getBody().path("hasApiKey").asBoolean()).isTrue();

        // 2. Reject ANONYMOUS + apiKey and demo + apiKey with 400.
        ResponseEntity<JsonNode> badAnon = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of(
                        "mode", "live",
                        "authenticationMode", "ANONYMOUS",
                        "apiKey", "sk-must-reject")),
                JsonNode.class);
        assertThat(badAnon.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);

        ResponseEntity<JsonNode> badDemo = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of("mode", "demo", "apiKey", "sk-must-reject")),
                JsonNode.class);
        assertThat(badDemo.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);

        // 3. POST /config/validate previews valid and invalid routes without mutating or echoing secrets.
        ResponseEntity<JsonNode> validPreview = rest.postForEntity(
                "/api/v1/config/validate",
                Map.of(
                        "mode", "live",
                        "provider", "google",
                        "api", "google-gemini",
                        "model", "gemini-2.5-flash",
                        "endpoint", "https://generativelanguage.googleapis.com/v1beta/models/"
                                + "{modelId}:streamGenerateContent?alt=sse"),
                JsonNode.class);
        assertThat(validPreview.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(validPreview.getBody().path("valid").asBoolean()).isTrue();
        assertThat(validPreview.getBody().path("normalizedOrigin").asText())
                .isEqualTo("https://generativelanguage.googleapis.com:443");
        assertThat(validPreview.getBody().path("resolvedEndpoint").asText())
                .contains("/gemini-2.5-flash:streamGenerateContent?alt=sse");

        ResponseEntity<JsonNode> invalidPreview = rest.postForEntity(
                "/api/v1/config/validate",
                Map.of(
                        "mode", "live",
                        "authenticationMode", "ANONYMOUS",
                        "apiKey", "sk-never-echo-me"),
                JsonNode.class);
        assertThat(invalidPreview.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(invalidPreview.getBody().path("valid").asBoolean()).isFalse();
        assertThat(invalidPreview.getBody().path("error").asText()).contains("ANONYMOUS");
        assertThat(invalidPreview.getBody().toString()).doesNotContain("sk-never-echo-me");

        // Config must remain untouched after validate preview.
        JsonNode unchanged = rest.getForObject("/api/v1/config", JsonNode.class);
        assertThat(unchanged.path("provider").asText()).isEqualTo("custom-gateway");
        assertThat(unchanged.path("hasApiKey").asBoolean()).isTrue();

        // 4. Switch to ANONYMOUS against MockWebServer and confirm keyless probe sends no Authorization header.
        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,"
                            + "\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\n"
                            + "data: [DONE]\n\n"));
            server.start();
            String baseUrl = server.url("/v1").toString();

            ResponseEntity<JsonNode> anonSaved = rest.exchange(
                    "/api/v1/config",
                    HttpMethod.PUT,
                    new HttpEntity<>(Map.of(
                            "mode", "live",
                            "provider", "ollama",
                            "api", "openai-completions",
                            "model", "llama3.2",
                            "endpoint", baseUrl,
                            "authenticationMode", "ANONYMOUS")),
                    JsonNode.class);
            assertThat(anonSaved.getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(anonSaved.getBody().path("authenticationMode").asText()).isEqualTo("ANONYMOUS");
            assertThat(anonSaved.getBody().path("hasApiKey").asBoolean()).isFalse();
            assertThat(anonSaved.getBody().path("apiKeySource").asText()).isEqualTo("none");

            ResponseEntity<JsonNode> probe = rest.postForEntity("/api/v1/config/test", null, JsonNode.class);
            assertThat(probe.getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(probe.getBody().path("ok").asBoolean()).isTrue();
            RecordedRequest recorded = server.takeRequest(5, TimeUnit.SECONDS);
            assertThat(recorded).isNotNull();
            assertThat(recorded.getHeader("Authorization")).isNull();
        }

        // 5. Switch back to API_KEY: manual key must NOT resurrect and default credentialId is restored.
        ResponseEntity<JsonNode> backToApiKey = rest.exchange(
                "/api/v1/config",
                HttpMethod.PUT,
                new HttpEntity<>(Map.of(
                        "mode", "live",
                        "provider", "custom-gateway",
                        "api", "openai-completions",
                        "model", "gpt-4o-mini",
                        "endpoint", "https://gateway.example.com/v1",
                        "authenticationMode", "API_KEY")),
                JsonNode.class);
        assertThat(backToApiKey.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(backToApiKey.getBody().path("authenticationMode").asText()).isEqualTo("API_KEY");
        assertThat(backToApiKey.getBody().path("hasApiKey").asBoolean()).isFalse();
        assertThat(runtimeManager.currentConfig().credentialId()).isEqualTo("OPENAI_API_KEY");

        // 6. Actuator health MUST stay UP after hot-swaps closed the startup runtime.
        ResponseEntity<JsonNode> actuatorHealth = rest.getForEntity("/actuator/health", JsonNode.class);
        assertThat(actuatorHealth.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(actuatorHealth.getBody().path("status").asText()).isEqualTo("UP");
    }

    /** Verifies /api/v1/health responds UP via single-pass store summary. */
    @Test
    void apiHealthReportsUpWithRunCounts() {
        ResponseEntity<JsonNode> health = rest.getForEntity("/api/v1/health", JsonNode.class);
        assertThat(health.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(health.getBody().path("status").asText()).isEqualTo("UP");
        assertThat(health.getBody().has("activeRuns")).isTrue();
        assertThat(health.getBody().has("waitingRuns")).isTrue();
        assertThat(health.getBody().has("unknownOutcomeRuns")).isTrue();
    }

    private SseCapture readSseStream(String sessionId, String runId, String lastEventId) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder()
                .uri(URI.create("http://127.0.0.1:" + port
                        + "/api/v1/sessions/" + sessionId + "/runs/" + runId + "/events"))
                .header("Accept", "text/event-stream")
                .timeout(Duration.ofSeconds(30))
                .GET();
        if (lastEventId != null && !lastEventId.isBlank()) {
            request.header("Last-Event-ID", lastEventId);
        }
        HttpResponse<Stream<String>> response = HttpClient.newHttpClient()
                .send(request.build(), HttpResponse.BodyHandlers.ofLines());
        assertThat(response.statusCode()).isEqualTo(200);
        String headerEpoch = response.headers().firstValue("X-Ja-Stream-Epoch").orElse(null);
        List<SseFrame> frames = new ArrayList<>();
        String currentId = null;
        String currentEvent = null;
        StringBuilder currentData = new StringBuilder();
        try (Stream<String> lines = response.body()) {
            for (String line : (Iterable<String>) lines::iterator) {
                if (line.isEmpty()) {
                    if (currentData.length() > 0) {
                        JsonNode json = SSE_JSON.readTree(currentData.toString());
                        frames.add(new SseFrame(
                                currentId,
                                currentEvent != null ? currentEvent : json.path("event").asText(),
                                json.path("deliveryMode").asText(),
                                json.path("streamEpoch").asLong(-1L)));
                    }
                    currentId = null;
                    currentEvent = null;
                    currentData.setLength(0);
                } else if (line.startsWith("id:")) {
                    currentId = line.substring(3).trim();
                } else if (line.startsWith("event:")) {
                    currentEvent = line.substring(6).trim();
                } else if (line.startsWith("data:")) {
                    if (currentData.length() > 0) {
                        currentData.append('\n');
                    }
                    currentData.append(line.substring(5).trim());
                }
            }
        }
        if (currentData.length() > 0) {
            JsonNode json = SSE_JSON.readTree(currentData.toString());
            frames.add(new SseFrame(
                    currentId,
                    currentEvent != null ? currentEvent : json.path("event").asText(),
                    json.path("deliveryMode").asText(),
                    json.path("streamEpoch").asLong(-1L)));
        }
        return new SseCapture(headerEpoch, List.copyOf(frames));
    }

    private static void assertAllFramesUseEpoch(List<SseFrame> frames, long expectedEpoch) {
        String expectedEpochText = String.valueOf(expectedEpoch);
        for (SseFrame frame : frames) {
            assertThat(frame.streamEpoch())
                    .as("JSON streamEpoch for event=%s mode=%s id=%s",
                            frame.eventName(), frame.deliveryMode(), frame.id())
                    .isEqualTo(expectedEpoch);
            if (frame.id() != null && frame.id().contains(":")) {
                String[] parts = frame.id().split(":");
                assertThat(parts).hasSize(3);
                assertThat(parts[1])
                        .as("dual-cursor epoch segment for event=%s mode=%s id=%s",
                                frame.eventName(), frame.deliveryMode(), frame.id())
                        .isEqualTo(expectedEpochText);
            }
        }
    }

    private record SseFrame(String id, String eventName, String deliveryMode, long streamEpoch) {}

    private record SseCapture(String streamEpochHeader, List<SseFrame> frames) {}

    private String createSession(String title) {
        ResponseEntity<JsonNode> created = rest.postForEntity(
                "/api/v1/sessions", Map.of("title", title), JsonNode.class);
        assertThat(created.getStatusCode()).isEqualTo(HttpStatus.CREATED);
        return created.getBody().path("sessionId").asText();
    }

    private JsonNode awaitSuspensionKind(String sessionId, String runId, String expectedKind)
            throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            JsonNode status = rest.getForObject(
                    "/api/v1/sessions/{sid}/runs/{rid}/suspension", JsonNode.class, sessionId, runId);
            if (status != null && status.path("hasOpen").asBoolean()) {
                JsonNode batch = status.path("batch");
                if (batch.path("items").size() > 0
                        && expectedKind.equals(batch.path("items").get(0).path("kind").asText())) {
                    return batch;
                }
            }
            Thread.sleep(25L);
        }
        throw new AssertionError("Timed out waiting for suspension kind " + expectedKind);
    }

    private JsonNode awaitRunState(String sessionId, String runId, String expectedState)
            throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            JsonNode snapshot = rest.getForObject(
                    "/api/v1/sessions/{sid}/runs/{rid}", JsonNode.class, sessionId, runId);
            if (snapshot != null && expectedState.equals(snapshot.path("state").asText())) {
                return snapshot;
            }
            Thread.sleep(25L);
        }
        throw new AssertionError("Timed out waiting for run state " + expectedState);
    }
}
