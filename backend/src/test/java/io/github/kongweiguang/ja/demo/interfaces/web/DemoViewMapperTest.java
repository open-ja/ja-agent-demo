/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.agent.domain.approval.ApprovalDecision;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalResolution;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalSubmission;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalRequest;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalView;
import io.github.kongweiguang.ja.agent.domain.output.OutputStrategyMode;
import io.github.kongweiguang.ja.agent.domain.session.AttachmentRef;
import io.github.kongweiguang.ja.agent.domain.session.EntryType;
import io.github.kongweiguang.ja.agent.domain.session.MessageCodec;
import io.github.kongweiguang.ja.agent.domain.session.SessionEntry;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.domain.model.ImageContent;
import io.github.kongweiguang.ja.ai.domain.model.MediaModality;
import io.github.kongweiguang.ja.ai.domain.model.StopReason;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.model.Usage;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.domain.output.IncidentReport;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OutputContractView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * Pure mapper tests for Phase 8 projections without persistence or binary attachment loading.
 *
 * @author kongweiguang
 */
class DemoViewMapperTest {
    /** Verifies the three built-in records expose display metadata and real object schemas. */
    @Test
    void outputContractsExposeThreeBuiltInContractsWithSchemas() {
        List<OutputContractView> contracts = DemoViewMapper.outputContracts(DemoOutputContracts.all());
        assertThat(contracts).hasSize(3);
        assertThat(contracts).extracting(OutputContractView::id)
                .containsExactly(
                        "incident_report_v1", "code_review_v1", "order_analysis_v1");
        assertThat(contracts).allSatisfy(contract -> {
            assertThat(contract.name()).isNotBlank();
            assertThat(contract.description()).isNotBlank();
            assertThat(contract.strategy()).isEqualTo("AUTO");
            assertThat(contract.maxCorrectionAttempts()).isEqualTo(2);
            assertThat(contract.schema()).containsEntry("type", "object");
        });
    }

    /** Verifies structured records and domain schemas convert into string-keyed maps. */
    @Test
    void structuredOutputMapsRecordValueAndGeneratedSchema() {
        IncidentReport report = new IncidentReport(
                "订单异常", "HIGH", List.of("重复扣款"), List.of("核对流水"));
        StructuredOutputView view = DemoViewMapper.structuredOutput(
                "run-1",
                "entry-final-1",
                "incident_report_v1",
                "事件分析报告",
                OutputStrategyMode.NATIVE_JSON_SCHEMA,
                1,
                true,
                report,
                DemoOutputContracts.INCIDENT_REPORT.contract().schema(),
                "{\"title\":\"订单异常\"}");
        assertThat(view.runId()).isEqualTo("run-1");
        assertThat(view.finalEntryId()).isEqualTo("entry-final-1");
        assertThat(view.contractId()).isEqualTo("incident_report_v1");
        assertThat(view.contractName()).isEqualTo("事件分析报告");
        assertThat(view.strategyUsed()).isEqualTo("NATIVE_JSON_SCHEMA");
        assertThat(view.correctionAttempts()).isEqualTo(1);
        assertThat(view.valid()).isTrue();
        assertThat(view.value()).containsEntry("title", "订单异常").containsKey("findings");
        assertThat(view.schema()).containsEntry("type", "object");
        assertThat(view.rawJson()).contains("title");

        StructuredOutputView fallback = DemoViewMapper.structuredOutput(
                "run-2", null, "incident_report_v1", "事件分析报告", null,
                0, false, null, null, "not-json");
        assertThat(fallback.finalEntryId()).isNull();
        assertThat(fallback.strategyUsed()).isEqualTo("AUTO");
    }

    /** Verifies approval batches and recorded resolutions map to the frozen transport DTO. */
    @Test
    void approvalBatchMapsArgumentSummaryStatusAndResolution() {
        Instant created = Instant.parse("2026-12-21T10:00:00Z");
        Instant expires = Instant.parse("2026-12-22T10:00:00Z");
        ApprovalRequest request = new ApprovalRequest(
                "approval-1",
                "batch-1",
                SessionKey.of("session-1"),
                "run-1",
                1,
                0,
                "call-1",
                "refund_order",
                JsonObject.builder().put("orderId", "ORD-1024").build(),
                "退款需要人工确认",
                3L,
                "entry-tip",
                created,
                expires);
        ApprovalResolution resolution = new ApprovalResolution(
                "approval-1", ApprovalDecision.APPROVE, "demo-operator", "ok", created);
        ApprovalView approval = new ApprovalView(request, ApprovalStatus.APPROVED, resolution);
        var batch = new io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView(
                "batch-1", "run-1", 2L, 3L, List.of(approval), created);
        var mapped = DemoViewMapper.approvalBatch(batch);
        assertThat(mapped.batchId()).isEqualTo("batch-1");
        assertThat(mapped.runId()).isEqualTo("run-1");
        assertThat(mapped.batchVersion()).isEqualTo(2L);
        assertThat(mapped.expectedSessionVersion()).isEqualTo(3L);
        assertThat(mapped.state()).isEqualTo("READY");
        assertThat(mapped.approvals()).hasSize(1);
        assertThat(mapped.approvals().getFirst().argumentSummary())
                .containsEntry("orderId", "ORD-1024");
        assertThat(mapped.approvals().getFirst().status()).isEqualTo("APPROVED");
        assertThat(mapped.approvals().getFirst().resolution().decision()).isEqualTo("APPROVE");
        assertThat(mapped.approvals().getFirst().resolution().decidedBy())
                .isEqualTo("demo-operator");

        ApprovalView pending = new ApprovalView(
                new ApprovalRequest(
                        "approval-2", "batch-1", SessionKey.of("session-1"), "run-1",
                        1, 1, "call-2", "refund_order", JsonObject.builder().build(),
                        "second approval", 3L, "entry-tip", created, expires),
                ApprovalStatus.PENDING,
                null);
        var mixed = new io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView(
                "batch-1", "run-1", 2L, 3L, List.of(approval, pending), created);
        assertThat(DemoSessionController.pendingApprovalCount(batch)).isZero();
        assertThat(DemoSessionController.pendingApprovalCount(mixed)).isEqualTo(1);
    }

    /** Verifies persisted attachment references decode to metadata without loading binary bytes. */
    @Test
    void messageViewExtractsAttachmentMetadataWithoutPayloadResolution() {
        AttachmentRef reference = new AttachmentRef(
                "att-1", MediaModality.IMAGE, "image/png", null, 4L, "a".repeat(64));
        UserMessage message = new UserMessage(
                List.of(TextContent.of("查看这张图"), new ImageContent("AAAA", "image/png")),
                Instant.parse("2026-12-21T10:00:00Z"));
        JsonObject payload = MessageCodec.toJson(message, ignored -> reference);
        SessionEntry entry = new SessionEntry(
                "entry-1",
                "session-1",
                null,
                1L,
                EntryType.MESSAGE,
                payload,
                Instant.parse("2026-12-21T10:00:00Z"));
        MessageView view = DemoViewMapper.message(entry, "session-1");
        assertThat(view.role()).isEqualTo("user");
        assertThat(view.text()).isEqualTo("查看这张图");
        assertThat(view.attachments()).hasSize(1);
        assertThat(view.attachments().getFirst().attachmentId()).isEqualTo("att-1");
        assertThat(view.attachments().getFirst().modality()).isEqualTo("IMAGE");
        assertThat(view.attachments().getFirst().mimeType()).isEqualTo("image/png");
        assertThat(view.attachments().getFirst().sizeBytes()).isEqualTo(4L);
        assertThat(view.attachments().getFirst().previewUrl())
                .isEqualTo("/api/v1/sessions/session-1/attachments/att-1");
    }

    /** Verifies structured output is attached only to the exact persisted final entry id. */
    @Test
    void messageViewUsesExactStructuredFinalEntryId() {
        Instant created = Instant.parse("2026-12-21T10:00:00Z");
        AssistantMessage assistant = new AssistantMessage(
                List.of(TextContent.of("not-json")),
                "mock", "mock", "test-model", null, Usage.ZERO, StopReason.STOP,
                null, created, Duration.ZERO);
        SessionEntry entry = new SessionEntry(
                "entry-1", "session-1", null, 1L, EntryType.MESSAGE,
                MessageCodec.toJson(assistant), created);
        StructuredOutputView output = DemoViewMapper.structuredOutput(
                "run-1", "entry-1", "incident_report_v1", "事件分析报告", null,
                2, false, null, null, "not-json");

        MessageView matched = DemoViewMapper.message(
                entry, "session-1", Map.of("entry-1", output));
        MessageView unmatched = DemoViewMapper.message(
                entry, "session-1", Map.of("another-entry", output));

        assertThat(matched.structuredOutput()).isSameAs(output);
        assertThat(matched.structuredOutput().strategyUsed()).isEqualTo("AUTO");
        assertThat(matched.structuredOutput().correctionAttempts()).isEqualTo(2);
        assertThat(unmatched.structuredOutput()).isNull();
    }

    /** Verifies child-run fields map one-to-one for collaboration cards. */
    @Test
    void childRunMapsAllFields() {
        Instant created = Instant.parse("2026-12-21T10:00:00Z");
        var view = DemoViewMapper.childRun(
                "sub-1", "run-child", "session-parent", "run-parent", "核对库存",
                "COMPLETED", 2, "库存正常", null, 125L, created);
        assertThat(view.childSessionId()).isEqualTo("sub-1");
        assertThat(view.childRunId()).isEqualTo("run-child");
        assertThat(view.parentSessionId()).isEqualTo("session-parent");
        assertThat(view.parentRunId()).isEqualTo("run-parent");
        assertThat(view.title()).isEqualTo("核对库存");
        assertThat(view.state()).isEqualTo("COMPLETED");
        assertThat(view.turns()).isEqualTo(2);
        assertThat(view.summary()).isEqualTo("库存正常");
        assertThat(view.errorMessage()).isNull();
        assertThat(view.durationMillis()).isEqualTo(125L);
        assertThat(view.createdAt()).isEqualTo(created);
    }
}
