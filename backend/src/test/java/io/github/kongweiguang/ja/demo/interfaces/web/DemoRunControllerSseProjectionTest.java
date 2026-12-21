/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalRequest;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalView;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;

/**
 * Verifies SSE projection restores the frontend-required epoch, batch id, and durable batch state.
 *
 * @author kongweiguang
 */
class DemoRunControllerSseProjectionTest {
    /** Enriches approval item batchId, batch state, and a missing top-level epoch. */
    @Test
    void sseMapperEnrichesApprovalPayloadWithoutOverwritingNativeEpoch() throws Exception {
        DemoRuntimeManager manager = mock(DemoRuntimeManager.class);
        SessionKey key = SessionKey.of("session-1");
        Instant created = Instant.parse("2026-12-21T10:00:00Z");
        ApprovalView approval = new ApprovalView(
                new ApprovalRequest(
                        "approval-1", "batch-1", key, "run-1", 1, 0, "call-1",
                        "refund_order", JsonObject.builder().build(), "approval required",
                        3L, "entry-1", created, created.plusSeconds(300)),
                ApprovalStatus.PENDING,
                null);
        ApprovalBatchView view = new ApprovalBatchView(
                "batch-1", "run-1", 2L, 3L, List.of(approval), created);
        when(manager.approvalBatchForRun(key, "run-1"))
                .thenReturn(Optional.of(new DemoRuntimeManager.ApprovalBatchSnapshot(
                        view, ApprovalBatchStatus.WAITING)));

        ObjectMapper mapper = DemoRunController.createSseMapper(
                manager, key, "run-1", "epoch-run-1");
        ObjectNode batch = mapper.createObjectNode();
        batch.put("batchId", "batch-1");
        batch.put("runId", "run-1");
        ObjectNode item = batch.putArray("approvals").addObject();
        item.put("approvalId", "approval-1");
        item.put("toolCallId", "call-1");
        item.put("status", "PENDING");
        ObjectNode event = mapper.createObjectNode();
        event.put("type", "approval_requested");
        event.set("batch", batch);

        JsonNode projected = mapper.readTree(mapper.writeValueAsString(event));

        assertThat(projected.path("streamEpoch").asText()).isEqualTo("epoch-run-1");
        assertThat(projected.path("batch").path("state").asText()).isEqualTo("WAITING");
        assertThat(projected.path("batch").path("approvals").get(0).path("batchId").asText())
                .isEqualTo("batch-1");

        ObjectNode resolved = mapper.createObjectNode();
        resolved.put("type", "approval_resolved");
        resolved.put("streamEpoch", "native-epoch");
        ObjectNode resolvedItem = resolved.putObject("approval");
        resolvedItem.put("approvalId", "approval-1");
        resolvedItem.put("toolCallId", "call-1");
        resolvedItem.put("status", "APPROVED");
        JsonNode resolvedProjection = mapper.readTree(mapper.writeValueAsString(resolved));
        assertThat(resolvedProjection.path("streamEpoch").asText()).isEqualTo("native-epoch");
        assertThat(resolvedProjection.path("approval").path("batchId").asText())
                .isEqualTo("batch-1");
    }
}
