/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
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
    @Autowired
    private TestRestTemplate rest;

    @Autowired
    private DemoRefundLedger refundLedger;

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
