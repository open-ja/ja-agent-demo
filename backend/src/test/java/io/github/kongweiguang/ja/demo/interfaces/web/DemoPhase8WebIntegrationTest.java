/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

/**
 * End-to-end web contract tests for multipart uploads, approvals, previews, structured output,
 * child runs, and observability summary responses.
 *
 * @author kongweiguang
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class DemoPhase8WebIntegrationTest {
    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private DemoRuntimeManager manager;

    /** Verifies PNG/PDF upload persistence, metadata extraction, preview headers, and isolation. */
    @Test
    void multipartUploadValidatesFilesAndServesSessionScopedPreview() throws Exception {
        String sessionId = createSession("multipart flow");
        byte[] png = validPng();
        byte[] pdf = validPdf();
        MockMultipartFile requestPart = jsonPart(Map.of("text", "请分析图片和 PDF 附件"));
        MockMultipartFile pngPart = new MockMultipartFile(
                "files", "chart.png", MediaType.IMAGE_PNG_VALUE, png);
        MockMultipartFile pdfPart = new MockMultipartFile(
                "files", "report.pdf", MediaType.APPLICATION_PDF_VALUE, pdf);

        MvcResult accepted = mvc.perform(multipart("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .file(requestPart)
                        .file(pngPart)
                        .file(pdfPart))
                .andExpect(status().isAccepted())
                .andReturn();
        JsonNode acceptedBody = readJson(accepted);
        String runId = acceptedBody.path("runId").asText();
        assertThat(runId).isNotBlank();
        assertThat(acceptedBody.path("streamEpoch").asText()).isNotBlank();
        awaitRun(runId);

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        JsonNode userMessage = findMessageWithAttachments(detail);
        assertThat(userMessage.path("attachments").size()).isEqualTo(2);
        assertThat(userMessage.path("text").asText()).isEqualTo("请分析图片和 PDF 附件");

        JsonNode imageMeta = findAttachment(detail, "image/png");
        JsonNode pdfMeta = findAttachment(detail, "application/pdf");
        assertThat(imageMeta.path("modality").asText()).isEqualTo("IMAGE");
        assertThat(imageMeta.path("sizeBytes").asLong()).isEqualTo(png.length);
        assertThat(pdfMeta.path("fileName").asText()).isEqualTo("report.pdf");
        assertThat(pdfMeta.path("sizeBytes").asLong()).isEqualTo(pdf.length);

        MvcResult imagePreview = mvc.perform(get(imageMeta.path("previewUrl").asText()))
                .andExpect(status().isOk())
                .andReturn();
        assertThat(imagePreview.getResponse().getContentType()).isEqualTo("image/png");
        assertThat(imagePreview.getResponse().getHeader("X-Content-Type-Options"))
                .isEqualTo("nosniff");
        assertThat(imagePreview.getResponse().getHeader("Cache-Control"))
                .isEqualTo("private, max-age=300");
        assertThat(imagePreview.getResponse().getHeader("Content-Disposition"))
                .startsWith("inline; filename=\"")
                .contains(".png");
        assertThat(imagePreview.getResponse().getContentAsByteArray()).isEqualTo(png);

        MvcResult pdfPreview = mvc.perform(get(pdfMeta.path("previewUrl").asText()))
                .andExpect(status().isOk())
                .andReturn();
        assertThat(pdfPreview.getResponse().getContentType()).isEqualTo("application/pdf");
        assertThat(pdfPreview.getResponse().getHeader("Content-Disposition"))
                .isEqualTo("inline; filename=\"report.pdf\"");
        assertThat(pdfPreview.getResponse().getContentAsByteArray()).isEqualTo(pdf);

        String otherSession = createSession("other session");
        mvc.perform(get("/api/v1/sessions/{sessionId}/attachments/{attachmentId}",
                        otherSession, pdfMeta.path("attachmentId").asText()))
                .andExpect(status().isNotFound());
    }

    /** Verifies disguised PNG rejection, oversized rejection, and text-or-file cross-field rules. */
    @Test
    void multipartUploadRejectsInvalidOversizedAndEmptyRequests() throws Exception {
        String sessionId = createSession("multipart rejection");

        MockMultipartFile fakePng = new MockMultipartFile(
                "files", "fake.png", MediaType.IMAGE_PNG_VALUE,
                "not a png".getBytes(StandardCharsets.UTF_8));
        mvc.perform(multipart("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .file(jsonPart(Map.of("text", "分析伪装的图片")))
                        .file(fakePng))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("A0701"));

        byte[] oversized = new byte[10 * 1024 * 1024 + 1];
        oversized[0] = (byte) 0x89;
        MockMultipartFile tooLarge = new MockMultipartFile(
                "files", "huge.png", MediaType.IMAGE_PNG_VALUE, oversized);
        mvc.perform(multipart("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .file(jsonPart(Map.of("text", "超限附件")))
                        .file(tooLarge))
                .andExpect(status().is(413))
                .andExpect(jsonPath("$.code").value("A0702"));

        mvc.perform(multipart("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .file(jsonPart(Map.of("text", "   "))))
                .andExpect(status().isBadRequest());
    }

    /** Verifies frozen approval status, stale-version 409, explicit resume, and decision resume. */
    @Test
    void approvalDecisionConflictResumeAndReconnectStateMatchContract() throws Exception {
        String sessionId = createSession("approval flow");
        MvcResult accepted = mvc.perform(post("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of(
                                "text", "演示一笔退款审批",
                                "operationKey", "approval-op-web"))))
                .andExpect(status().isAccepted())
                .andReturn();
        JsonNode acceptedBody = readJson(accepted);
        String runId = acceptedBody.path("runId").asText();
        String streamEpoch = acceptedBody.path("streamEpoch").asText();
        assertThat(streamEpoch).isNotBlank();

        JsonNode status = awaitPendingApproval(sessionId);
        assertThat(status.path("hasPending").asBoolean()).isTrue();
        JsonNode batch = status.path("batch");
        assertThat(batch.path("runId").asText()).isEqualTo(runId);
        assertThat(batch.path("state").asText()).isEqualTo("WAITING");
        assertThat(batch.path("approvals").size()).isEqualTo(1);
        JsonNode item = batch.path("approvals").get(0);
        String approvalId = item.path("approvalId").asText();
        long expectedVersion = batch.path("expectedSessionVersion").asLong();
        assertThat(item.path("toolName").asText()).isEqualTo("refund_order");
        assertThat(item.path("status").asText()).isEqualTo("PENDING");
        assertThat(item.path("argumentSummary").isObject()).isTrue();
        assertThat(item.path("resolution").isNull()).isTrue();

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("suspendedRunId").asText()).isEqualTo(runId);
        assertThat(detail.path("runState").asText()).isEqualTo("WAITING_APPROVAL");
        assertThat(detail.path("pendingApproval").path("batchId").asText())
                .isEqualTo(batch.path("batchId").asText());
        assertThat(detail.path("pendingApproval").path("state").asText())
                .isEqualTo("WAITING");
        assertThat(detail.path("streamEpoch").asText()).isEqualTo(streamEpoch);
        assertThat(detail.path("activeOperationKey").asText())
                .isEqualTo("approval-op-web");

        JsonNode operation = getJson(
                "/api/v1/sessions/{sessionId}/operations/{operationKey}",
                sessionId, "approval-op-web");
        assertThat(operation.path("operationKey").asText()).isEqualTo("approval-op-web");
        assertThat(operation.path("runId").asText()).isEqualTo(runId);
        assertThat(operation.path("state").asText()).isEqualTo("WAITING_APPROVAL");
        assertThat(operation.path("streamEpoch").asText()).isEqualTo(streamEpoch);
        mvc.perform(get("/api/v1/sessions/{sessionId}/operations/{operationKey}",
                        sessionId, "missing-operation"))
                .andExpect(status().isNotFound());
        JsonNode sessions = getJson("/api/v1/sessions");
        JsonNode summary = findSessionSummary(sessions, sessionId);
        assertThat(summary.path("suspendedRunId").asText()).isEqualTo(runId);
        assertThat(summary.path("runState").asText()).isEqualTo("WAITING_APPROVAL");
        assertThat(summary.path("pendingApprovalCount").asInt()).isEqualTo(1);
        assertThat(getJson("/api/v1/health").path("waitingRuns").asInt()).isGreaterThanOrEqualTo(1);

        MvcResult resume = mvc.perform(post(
                        "/api/v1/sessions/{sessionId}/runs/{runId}/resume", sessionId, runId))
                .andExpect(status().isAccepted())
                .andReturn();
        JsonNode resumed = readJson(resume);
        assertThat(resumed.path("runId").asText()).isEqualTo(runId);
        assertThat(resumed.path("sessionId").asText()).isEqualTo(sessionId);
        assertThat(resumed.path("streamEpoch").asText()).isEqualTo(streamEpoch);

        String decisionPath = "/api/v1/sessions/{sessionId}/approvals/{approvalId}/decision";
        mvc.perform(post(decisionPath, sessionId, approvalId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of(
                                "expectedSessionVersion", expectedVersion,
                                "decision", "EXPIRED"))))
                .andExpect(status().isBadRequest());

        mvc.perform(post(decisionPath, sessionId, approvalId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of(
                                "expectedSessionVersion", expectedVersion + 1,
                                "decision", "APPROVE"))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("A0409"));

        MvcResult decided = mvc.perform(post(decisionPath, sessionId, approvalId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of(
                                "expectedSessionVersion", expectedVersion,
                                "decision", "APPROVE",
                                "reason", "approved by test"))))
                .andExpect(status().isAccepted())
                .andReturn();
        JsonNode decision = readJson(decided);
        assertThat(decision.path("runId").asText()).isEqualTo(runId);
        assertThat(decision.path("batchId").asText()).isEqualTo(batch.path("batchId").asText());
        assertThat(decision.path("remaining").asInt()).isZero();
        assertThat(decision.path("resumed").asBoolean()).isTrue();
        assertThat(decision.path("batchVersion").asLong()).isGreaterThanOrEqualTo(1L);
        assertThat(decision.path("streamEpoch").asText()).isEqualTo(streamEpoch);
        JsonNode decisionBatch = decision.path("batch");
        if (decisionBatch.isObject()) {
            assertThat(decisionBatch.path("state").asText())
                    .isIn("WAITING", "READY", "EXECUTING", "OUTCOME_UNKNOWN");
        }

        awaitRun(runId);
        JsonNode after = getJson("/api/v1/sessions/{sessionId}/approvals", sessionId);
        assertThat(after.path("hasPending").asBoolean()).isFalse();
        assertThat(after.path("batch").isNull()).isTrue();
        assertThat(getJson("/api/v1/health").path("waitingRuns").asInt()).isZero();
    }

    /** Verifies mixed batch decisions expose accurate remaining count and state across endpoints. */
    @Test
    void mixedBatchSummaryCountsOnlyPendingApprovals() throws Exception {
        String sessionId = createSession("mixed batch summary");
        MvcResult accepted = mvc.perform(post("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(
                                Map.of("text", "批量处理两笔退款"))))
                .andExpect(status().isAccepted())
                .andReturn();
        String runId = readJson(accepted).path("runId").asText();
        JsonNode status = awaitPendingApproval(sessionId);
        JsonNode batch = status.path("batch");
        assertThat(batch.path("approvals").size()).isEqualTo(2);
        assertThat(batch.path("state").asText()).isEqualTo("WAITING");

        String decide = "/api/v1/sessions/{sessionId}/approvals/{approvalId}/decision";
        MvcResult first = mvc.perform(post(decide, sessionId,
                        batch.path("approvals").get(0).path("approvalId").asText())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of(
                                "expectedSessionVersion", batch.path("expectedSessionVersion").asLong(),
                                "decision", "APPROVE"))))
                .andExpect(status().isAccepted())
                .andReturn();
        assertThat(readJson(first).path("remaining").asInt()).isEqualTo(1);
        JsonNode partial = findSessionSummary(getJson("/api/v1/sessions"), sessionId);
        assertThat(partial.path("pendingApprovalCount").asInt()).isEqualTo(1);
        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("pendingApproval").path("state").asText())
                .isEqualTo("WAITING");

        mvc.perform(post(decide, sessionId,
                        batch.path("approvals").get(1).path("approvalId").asText())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of(
                                "expectedSessionVersion", batch.path("expectedSessionVersion").asLong(),
                                "decision", "DENY"))))
                .andExpect(status().isAccepted());
        awaitRun(runId);
        JsonNode finished = findSessionSummary(getJson("/api/v1/sessions"), sessionId);
        assertThat(finished.path("pendingApprovalCount").asInt()).isZero();
    }

    /** Verifies built-in contracts, capability listing, and validated structured output retrieval. */
    @Test
    void outputContractsAndStructuredOutputEndpointsMatchContract() throws Exception {
        JsonNode contracts = getJson("/api/v1/output-contracts");
        assertThat(contracts.isArray()).isTrue();
        assertThat(contracts.size()).isEqualTo(3);
        JsonNode incident = findContract(contracts, "incident_report_v1");
        assertThat(incident.path("name").asText()).isNotBlank();
        assertThat(incident.path("description").asText()).isNotBlank();
        assertThat(incident.path("strategy").asText()).isEqualTo("AUTO");
        assertThat(incident.path("maxCorrectionAttempts").asInt()).isEqualTo(2);
        assertThat(incident.path("schema").path("type").asText()).isEqualTo("object");

        JsonNode capabilities = getJson("/api/v1/capabilities");
        assertThat(capabilities.path("outputContracts").size()).isEqualTo(3);

        String sessionId = createSession("structured flow");
        Map<String, Object> request = new HashMap<>();
        request.put("text", "生成事件分析报告");
        request.put("operationKey", "structured-op-web");
        request.put("outputContractId", "incident_report_v1");
        MvcResult accepted = mvc.perform(post("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(request)))
                .andExpect(status().isAccepted())
                .andReturn();
        String runId = readJson(accepted).path("runId").asText();
        awaitRun(runId);

        JsonNode output = getJson("/api/v1/runs/{runId}/output", runId);
        assertThat(output.path("runId").asText()).isEqualTo(runId);
        assertThat(output.path("finalEntryId").asText()).isNotBlank();
        assertThat(output.path("contractId").asText()).isEqualTo("incident_report_v1");
        assertThat(output.path("contractName").asText()).isNotBlank();
        assertThat(output.path("strategyUsed").asText()).isNotBlank();
        assertThat(output.path("correctionAttempts").asInt()).isGreaterThanOrEqualTo(1);
        assertThat(output.path("valid").asBoolean()).isTrue();
        assertThat(output.path("value").path("title").asText()).isNotBlank();
        assertThat(output.path("value").path("findings").isArray()).isTrue();
        assertThat(output.path("schema").path("type").asText()).isEqualTo("object");
        assertThat(output.path("rawJson").asText()).contains("title");
        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        JsonNode structuredMessage = findStructuredMessage(detail, runId);
        assertThat(structuredMessage.path("structuredOutput").path("runId").asText())
                .isEqualTo(runId);
        assertThat(structuredMessage.path("structuredOutput").path("finalEntryId").asText())
                .isEqualTo(structuredMessage.path("entryId").asText());
        assertThat(structuredMessage.path("structuredOutput").path("strategyUsed").asText())
                .isNotBlank();
        assertThat(structuredMessage.path("structuredOutput").path("valid").asBoolean())
                .isTrue();

        mvc.perform(get("/api/v1/runs/{runId}/output", "missing-run"))
                .andExpect(status().isNotFound());
    }

    /**
     * Verifies {@code eligibleParentRunId} is populated after a normal completed chat and that
     * manual child spawn succeeds using it, even when no child has been spawned before.
     */
    @Test
    void eligibleParentRunIdPopulatedAfterCompletedChatAndEnablesManualDelegation() throws Exception {
        String sessionId = createSession("eligible parent flow");

        // A fresh session with zero runs has no eligible parent.
        JsonNode emptyDetail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(emptyDetail.path("eligibleParentRunId").isNull()).isTrue();

        // Complete a normal chat run.
        MvcResult accepted = mvc.perform(post("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of("text", "hello eligible parent"))))
                .andExpect(status().isAccepted())
                .andReturn();
        String runId = readJson(accepted).path("runId").asText();
        awaitRun(runId);

        // After completion, the latest non-cancelled durable run is the eligible parent.
        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("eligibleParentRunId").asText()).isEqualTo(runId);
        assertThat(detail.path("activeRunId").isNull()).isTrue();
        assertThat(detail.path("suspendedRunId").isNull()).isTrue();

        // Manual child spawn succeeds using the eligible parent run id.
        Map<String, Object> spawnBody = new HashMap<>();
        spawnBody.put("sessionId", sessionId);
        spawnBody.put("task", "检查库存记录");
        spawnBody.put("inheritContext", false);
        MvcResult spawned = mvc.perform(post("/api/v1/runs/{runId}/children", runId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(spawnBody)))
                .andExpect(status().isAccepted())
                .andReturn();
        JsonNode child = readJson(spawned);
        assertThat(child.path("parentRunId").asText()).isEqualTo(runId);
        assertThat(child.path("childRunId").asText()).isNotBlank();
    }

    /** Verifies explicit child spawn/list responses and child projection on session detail. */
    @Test
    void childRunSpawnListAndSessionDetailMatchContract() throws Exception {
        String sessionId = createSession("child flow");
        MvcResult accepted = mvc.perform(post("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of("text", "hello child flow"))))
                .andExpect(status().isAccepted())
                .andReturn();
        String parentRunId = readJson(accepted).path("runId").asText();
        awaitRun(parentRunId);

        Map<String, Object> spawnBody = new HashMap<>();
        spawnBody.put("sessionId", sessionId);
        spawnBody.put("task", "检查库存记录");
        spawnBody.put("backgroundSummary", "父任务摘要");
        spawnBody.put("inheritContext", true);
        MvcResult spawned = mvc.perform(post("/api/v1/runs/{runId}/children", parentRunId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(spawnBody)))
                .andExpect(status().isAccepted())
                .andReturn();
        JsonNode child = readJson(spawned);
        assertThat(child.path("childSessionId").asText()).isNotBlank();
        assertThat(child.path("childRunId").asText()).isNotBlank();
        assertThat(child.path("parentSessionId").asText()).isEqualTo(sessionId);
        assertThat(child.path("parentRunId").asText()).isEqualTo(parentRunId);
        assertThat(child.path("title").asText()).contains("检查库存");

        JsonNode children = getJson(
                "/api/v1/runs/" + parentRunId + "/children?sessionId=" + sessionId);
        assertThat(children.isArray()).isTrue();
        assertThat(children.size()).isGreaterThanOrEqualTo(1);
        assertThat(children.get(0).path("childRunId").asText())
                .isEqualTo(child.path("childRunId").asText());

        JsonNode terminalChild = awaitChildTerminal(parentRunId, sessionId);
        assertThat(terminalChild.path("state").asText()).isIn("COMPLETED", "FAILED", "CANCELLED");

        JsonNode detail = getJson("/api/v1/sessions/{sessionId}", sessionId);
        assertThat(detail.path("children").size()).isGreaterThanOrEqualTo(1);
        assertThat(detail.path("children").get(0).path("childSessionId").asText())
                .isEqualTo(child.path("childSessionId").asText());
    }

    /** Verifies the observability summary returns the full contract backed by live meters. */
    @Test
    void observabilitySummaryReturnsAllMetricSections() throws Exception {
        String sessionId = createSession("metrics flow");
        MvcResult accepted = mvc.perform(post("/api/v1/sessions/{sessionId}/runs", sessionId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of("text", "hello metrics"))))
                .andExpect(status().isAccepted())
                .andReturn();
        awaitRun(readJson(accepted).path("runId").asText());

        JsonNode summary = awaitRecordedSummary();
        assertThat(summary.path("available").asBoolean()).isTrue();
        assertThat(summary.path("capturedAt").asText()).isNotBlank();
        assertThat(summary.has("activeRuns")).isTrue();
        assertThat(summary.has("waitingRuns")).isTrue();
        assertThat(summary.path("modelCalls").asLong()).isGreaterThan(0L);
        assertThat(summary.path("completedRuns").asLong()).isGreaterThan(0L);
        assertThat(summary.path("tokens").path("total").asLong()).isGreaterThan(0L);
        assertThat(summary.path("tools").has("success")).isTrue();
        assertThat(summary.path("approvals").has("requested")).isTrue();
        assertThat(summary.path("subRuns").has("total")).isTrue();
        assertThat(summary.path("recentLatenciesMs").isArray()).isTrue();
        assertThat(summary.path("recentLatenciesMs").size()).isGreaterThan(0);
        assertThat(summary.path("modelP95LatencyMs").asDouble()).isGreaterThanOrEqualTo(0.0);
    }

    /** Creates one isolated session through the real web adapter. */
    private String createSession(String title) throws Exception {
        MvcResult result = mvc.perform(post("/api/v1/sessions")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(Map.of("title", title))))
                .andExpect(status().isCreated())
                .andReturn();
        return readJson(result).path("sessionId").asText();
    }

    /** Builds a MockMvc multipart request part carrying JSON metadata. */
    private MockMultipartFile jsonPart(Map<String, Object> body) throws Exception {
        return new MockMultipartFile(
                "request", "", MediaType.APPLICATION_JSON_VALUE,
                objectMapper.writeValueAsBytes(body));
    }

    /** Performs a GET and parses a successful JSON response. */
    private JsonNode getJson(String path, Object... variables) throws Exception {
        MvcResult result = mvc.perform(get(path, variables))
                .andExpect(status().isOk())
                .andReturn();
        return readJson(result);
    }

    /** Parses one MockMvc response body as JSON. */
    private JsonNode readJson(MvcResult result) throws Exception {
        return objectMapper.readTree(result.getResponse().getContentAsByteArray());
    }

    /** Waits for a background run result through the real runtime manager. */
    private void awaitRun(String runId) throws Exception {
        manager.requireRun(runId).result().toCompletableFuture().get(25, TimeUnit.SECONDS);
    }

    /** Polls observability until the completed run's counters have been recorded. */
    private JsonNode awaitRecordedSummary() throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        JsonNode body = getJson("/api/v1/observability/summary");
        while (System.nanoTime() < deadline) {
            if (body.path("available").asBoolean()
                    && body.path("modelCalls").asLong() > 0L
                    && body.path("completedRuns").asLong() > 0L
                    && body.path("tokens").path("total").asLong() > 0L) {
                return body;
            }
            Thread.sleep(20L);
            body = getJson("/api/v1/observability/summary");
        }
        return body;
    }

    /** Polls the approval endpoint until a frozen batch is durably pending. */
    private JsonNode awaitPendingApproval(String sessionId) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            JsonNode body = getJson("/api/v1/sessions/{sessionId}/approvals", sessionId);
            if (body.path("hasPending").asBoolean()) {
                return body;
            }
            Thread.sleep(20L);
        }
        throw new AssertionError("Approval did not become pending for session " + sessionId);
    }

    /** Polls children until the spawned child run reaches a terminal state. */
    private JsonNode awaitChildTerminal(String parentRunId, String sessionId) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < deadline) {
            JsonNode children = getJson(
                    "/api/v1/runs/" + parentRunId + "/children?sessionId=" + sessionId);
            if (children.isArray() && !children.isEmpty()) {
                JsonNode child = children.get(0);
                String state = child.path("state").asText();
                if ("COMPLETED".equals(state) || "FAILED".equals(state)
                        || "CANCELLED".equals(state)) {
                    return child;
                }
            }
            Thread.sleep(25L);
        }
        throw new AssertionError("Child run did not reach a terminal state");
    }

    /** Finds the first message carrying persisted attachment metadata. */
    private static JsonNode findMessageWithAttachments(JsonNode detail) {
        for (JsonNode message : detail.path("messages")) {
            if (message.path("attachments").isArray()
                    && message.path("attachments").size() > 0) {
                return message;
            }
        }
        throw new AssertionError("No message with attachments: " + detail);
    }

    /** Finds one attachment by MIME type among persisted message projections. */
    private static JsonNode findAttachment(JsonNode detail, String mimeType) {
        for (JsonNode message : detail.path("messages")) {
            for (JsonNode attachment : message.path("attachments")) {
                if (mimeType.equals(attachment.path("mimeType").asText())) {
                    return attachment;
                }
            }
        }
        throw new AssertionError("No attachment with mimeType " + mimeType);
    }

    /** Finds one session summary by session id. */
    private static JsonNode findSessionSummary(JsonNode sessions, String sessionId) {
        for (JsonNode session : sessions) {
            if (sessionId.equals(session.path("sessionId").asText())) {
                return session;
            }
        }
        throw new AssertionError("Session summary not found: " + sessionId);
    }

    /** Finds the exact persisted assistant message carrying structured output for a run. */
    private static JsonNode findStructuredMessage(JsonNode detail, String runId) {
        for (JsonNode message : detail.path("messages")) {
            if (message.path("structuredOutput").isObject()
                    && runId.equals(message.path("structuredOutput").path("runId").asText())) {
                return message;
            }
        }
        throw new AssertionError("No structured message for run " + runId);
    }

    /** Finds one output contract by id. */
    private static JsonNode findContract(JsonNode contracts, String id) {
        for (JsonNode contract : contracts) {
            if (id.equals(contract.path("id").asText())) {
                return contract;
            }
        }
        throw new AssertionError("Output contract not found: " + id);
    }

    /** Returns a complete 1x1 PNG with valid IHDR, IDAT, and IEND chunks. */
    private static byte[] validPng() {
        return Base64.getDecoder().decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
    }

    /** Builds a structurally valid single-page PDF with exact xref offsets for the format inspector. */
    private static byte[] validPdf() {
        String header = "%PDF-1.4\n";
        String catalog = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        String pages = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        String page = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n";
        int catalogOffset = header.length();
        int pagesOffset = catalogOffset + catalog.length();
        int pageOffset = pagesOffset + pages.length();
        int xrefOffset = pageOffset + page.length();
        String xref = "xref\n0 4\n0000000000 65535 f \n"
                + String.format(Locale.ROOT, "%010d 00000 n \n", catalogOffset)
                + String.format(Locale.ROOT, "%010d 00000 n \n", pagesOffset)
                + String.format(Locale.ROOT, "%010d 00000 n \n", pageOffset)
                + "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n"
                + xrefOffset + "\n%%EOF\n";
        return (header + catalog + pages + page + xref).getBytes(StandardCharsets.US_ASCII);
    }
}
