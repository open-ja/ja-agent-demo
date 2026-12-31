/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.ai.json.JsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonMaps;
import io.github.kongweiguang.ja.ai.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.model.CompatibilityProfile;
import io.github.kongweiguang.ja.ai.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.model.DocumentContent;
import io.github.kongweiguang.ja.ai.model.ImageContent;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.Message;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.ResponseFormat;
import io.github.kongweiguang.ja.ai.model.StopReason;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ToolCall;
import io.github.kongweiguang.ja.ai.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import io.github.kongweiguang.ja.ai.stream.AssistantMessageEvent;
import io.github.kongweiguang.ja.ai.stream.CancellationTokenSource;
import io.github.kongweiguang.ja.ai.stream.EventStream;
import io.github.kongweiguang.ja.ai.stream.ModelEventSink;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import java.math.BigDecimal;
import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

/**
 * Scenario routing, flagship order-refund loop, structured correction, and capability tests for
 * the credential-free simulated provider.
 *
 * @author kongweiguang
 */
class DemoSimulatedProviderTest {
    private static final JsonCodec CODEC = new JacksonJsonCodec();
    private static final ModelCapabilities FULL_CAPABILITIES = new ModelCapabilities(
            true,
            true,
            true,
            true,
            Set.of(
                    MediaModality.TEXT,
                    MediaModality.IMAGE,
                    MediaModality.PDF,
                    MediaModality.TEXT_DOCUMENT),
            allMimeTypes(),
            AttachmentLimits.defaults());

    /** Verifies all deterministic prompt triggers including the flagship Ja 1.0 workflow. */
    @Test
    void detectsFlagshipAndExistingScenarios() {
        assertThat(DemoScenario.detect("订单退款分析")).isEqualTo(DemoScenario.ORDER_REFUND_FLAGSHIP);
        assertThat(DemoScenario.detect("演练 OUTCOME_UNKNOWN")).isEqualTo(DemoScenario.ORDER_REFUND_FLAGSHIP);
        assertThat(DemoScenario.detect("演示一笔退款审批")).isEqualTo(DemoScenario.APPROVAL_SINGLE);
        assertThat(DemoScenario.detect("refund approval")).isEqualTo(DemoScenario.APPROVAL_SINGLE);
        assertThat(DemoScenario.detect("批量处理两笔退款")).isEqualTo(DemoScenario.APPROVAL_BATCH);
        assertThat(DemoScenario.detect("batch refund")).isEqualTo(DemoScenario.APPROVAL_BATCH);
        assertThat(DemoScenario.detect("演示审批过期")).isEqualTo(DemoScenario.APPROVAL_EXPIRY);
        assertThat(DemoScenario.detect("生成事件分析报告")).isEqualTo(DemoScenario.STRUCTURED_RETRY);
        assertThat(DemoScenario.detect("委派一个数据库分析任务")).isEqualTo(DemoScenario.SUBRUN);
        assertThat(DemoScenario.detect("上传订单凭证并分析退款")).isEqualTo(DemoScenario.COMBINED);
        assertThat(DemoScenario.detect("排查线上故障")).isEqualTo(DemoScenario.INCIDENT);
        assertThat(DemoScenario.detect("计算 (10 + 5) * 2")).isEqualTo(DemoScenario.CALC);
        assertThat(DemoScenario.detect("长任务演示")).isEqualTo(DemoScenario.LONG);
        assertThat(DemoScenario.detect("帮我查一下发票")).isEqualTo(DemoScenario.TOOL_SEARCH_DEMO);
        assertThat(DemoScenario.detect("Please check invoice INV-2026-9901")).isEqualTo(DemoScenario.TOOL_SEARCH_DEMO);
        assertThat(DemoScenario.detect("你好")).isEqualTo(DemoScenario.GENERAL);
    }

    /** Verifies the flagship workflow steps through query, ask_user, risk-reviewer, wait, refund, and output. */
    @Test
    void flagshipOrderRefundExecutesAllJa10Stages() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        String prompt = "订单退款分析 ORD-20261221-1024";
        List<ToolDefinition> tools = List.of(
                definition("query_order"),
                definition("check_inventory"),
                definition("ask_user"),
                definition("delegate_subtask"),
                definition("wait_subtasks"),
                definition("refund_order"));
        ResponseFormat format = new ResponseFormat(
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                true);

        List<Message> messages = new ArrayList<>(List.of(UserMessage.text(prompt)));
        AssistantMessage t1 = complete(provider, request("run-flagship", 0, messages, tools, format));
        assertThat(t1.toolCalls()).extracting(ToolCall::name)
                .containsExactly("query_order", "check_inventory");
        messages.add(ToolResultMessage.text(t1.toolCalls().get(0).id(), "query_order", "{\"orderId\":\"ORD-20261221-1024\"}"));
        messages.add(ToolResultMessage.text(t1.toolCalls().get(1).id(), "check_inventory", "{\"status\":\"IN_STOCK\"}"));

        AssistantMessage t2 = complete(provider, request("run-flagship", 1, messages, tools, format));
        assertThat(t2.toolCalls()).extracting(ToolCall::name).containsExactly("ask_user");
        messages.add(ToolResultMessage.text(
                t2.toolCalls().getFirst().id(),
                "ask_user",
                "{\"refundReason\":\"外包装严重变形，买家拒收\",\"refundMethod\":\"STORE_CREDIT\"}"));

        AssistantMessage t3 = complete(provider, request("run-flagship", 2, messages, tools, format));
        assertThat(t3.toolCalls()).extracting(ToolCall::name).containsExactly("delegate_subtask");
        assertThat(JsonMaps.getString(t3.toolCalls().getFirst().arguments(), "profileId")).isEqualTo("risk-reviewer");
        assertThat(t3.toolCalls().getFirst().arguments().containsKey("backgroundSummary")).isTrue();
        messages.add(ToolResultMessage.text(
                t3.toolCalls().getFirst().id(),
                "delegate_subtask",
                "{\"childSessionId\":\"c-1\",\"childRunId\":\"cr-1\"}"));

        AssistantMessage t4 = complete(provider, request("run-flagship", 3, messages, tools, format));
        assertThat(t4.toolCalls()).extracting(ToolCall::name).containsExactly("wait_subtasks");
        messages.add(ToolResultMessage.text(
                t4.toolCalls().getFirst().id(),
                "wait_subtasks",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\","
                        + "\"summaryText\":\"VERDICT: PASS\\n订单金额 128.00，库存充足，低风险可通过\"}]}"));

        AssistantMessage t5 = complete(provider, request("run-flagship", 4, messages, tools, format));
        assertThat(t5.toolCalls()).extracting(ToolCall::name).containsExactly("refund_order");
        assertThat(JsonMaps.getString(t5.toolCalls().getFirst().arguments(), "reason"))
                .isEqualTo("外包装严重变形，买家拒收");
        assertThat(JsonMaps.getString(t5.toolCalls().getFirst().arguments(), "refundMethod"))
                .isEqualTo("STORE_CREDIT");
        messages.add(ToolResultMessage.text(
                t5.toolCalls().getFirst().id(),
                "refund_order",
                "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-20261221-1024\",\"amount\":\"128.00\","
                        + "\"refundMethod\":\"STORE_CREDIT\"}"));

        AssistantMessage t6 = complete(provider, request("run-flagship", 5, messages, tools, format));
        assertThat(t6.stopReason()).isEqualTo(StopReason.STOP);
        Map<String, Object> output = CODEC.parseObject(t6.text());
        assertThat(JsonMaps.getString(output, "orderId")).isEqualTo("ORD-20261221-1024");
        assertThat(output.get("risks").toString()).contains("STORE_CREDIT");
    }

    /** Verifies invalid, empty, timed-out, failed, or cancelled risk reviews block refund_order. */
    @Test
    void flagshipBlocksRefundWhenRiskReviewFailsOrEmptyOrTimedOut() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        List<ToolDefinition> tools = List.of(
                definition("query_order"),
                definition("check_inventory"),
                definition("ask_user"),
                definition("delegate_subtask"),
                definition("wait_subtasks"),
                definition("refund_order"));
        ResponseFormat format = new ResponseFormat(
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                true);
        List<String> invalidWaitResults = List.of(
                "{\"timedOut\":false,\"outcomes\":[]}",
                "{\"timedOut\":true,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\",\"summaryText\":\"ok\"}]}",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"CANCELLED\",\"summaryText\":\"cancelled\"}]}",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"FAILED\",\"errorMessage\":\"boom\"}]}",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"OUTCOME_UNKNOWN\",\"summaryText\":\"unknown\"}]}",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\",\"summaryText\":\"   \"}]}");

        for (int index = 0; index < invalidWaitResults.size(); index++) {
            List<Message> messages = List.of(
                    UserMessage.text("订单退款分析 ORD-20261221-1024"),
                    ToolResultMessage.text("q-1", "query_order", "{\"orderId\":\"ORD-20261221-1024\"}"),
                    ToolResultMessage.text("i-1", "check_inventory", "{\"status\":\"IN_STOCK\"}"),
                    ToolResultMessage.text("a-1", "ask_user", "{\"refundReason\":\"自定义破损原因\"}"),
                    ToolResultMessage.text("d-1", "delegate_subtask", "{\"childSessionId\":\"c-1\",\"childRunId\":\"cr-1\"}"),
                    ToolResultMessage.text("w-1", "wait_subtasks", invalidWaitResults.get(index)));

            AssistantMessage blocked = complete(
                    provider, request("run-blocked-" + index, 4, messages, tools, format));
            assertThat(blocked.stopReason()).isEqualTo(StopReason.STOP);
            assertThat(blocked.toolCalls()).isEmpty();
            Map<String, Object> output = CODEC.parseObject(blocked.text());
            assertThat(JsonMaps.getString(output, "status")).isEqualTo("RISK_REVIEW_BLOCKED");
        }
    }

    /** Verifies missing or blank refundReason never falls back to a fabricated default reason. */
    @Test
    void flagshipNeverFabricatesDefaultReasonWhenAskUserMissingOrBlank() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        List<ToolDefinition> tools = List.of(
                definition("query_order"),
                definition("check_inventory"),
                definition("ask_user"),
                definition("delegate_subtask"),
                definition("wait_subtasks"),
                definition("refund_order"));
        ResponseFormat format = new ResponseFormat(
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                true);
        List<String> invalidAskResults = List.of(
                "{}",
                "{\"refundReason\":\"   \"}",
                "JsonObject[fields={refundReason=JsonString[value=破损]}]",
                "{\"refundReason\":\"自定义\",\"refundMethod\":\"CRYPTO\"}");

        for (int index = 0; index < invalidAskResults.size(); index++) {
            List<Message> messages = List.of(
                    UserMessage.text("订单退款分析 ORD-20261221-1024"),
                    ToolResultMessage.text("q-1", "query_order", "{\"orderId\":\"ORD-20261221-1024\"}"),
                    ToolResultMessage.text("i-1", "check_inventory", "{\"status\":\"IN_STOCK\"}"),
                    ToolResultMessage.text("a-1", "ask_user", invalidAskResults.get(index)),
                    ToolResultMessage.text("d-1", "delegate_subtask", "{\"childSessionId\":\"c-1\",\"childRunId\":\"cr-1\"}"),
                    ToolResultMessage.text("w-1", "wait_subtasks",
                            "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\",\"summaryText\":\"VERDICT: PASS\\nlow risk\"}]}"));

            AssistantMessage blocked = complete(
                    provider, request("run-ask-invalid-" + index, 4, messages, tools, format));
            assertThat(blocked.stopReason()).isEqualTo(StopReason.STOP);
            assertThat(blocked.toolCalls()).isEmpty();
            assertThat(blocked.text()).doesNotContain("商品运输破损");
            Map<String, Object> output = CODEC.parseObject(blocked.text());
            assertThat(JsonMaps.getString(output, "status")).isEqualTo("PENDING_USER_INPUT");
        }
    }

    /** Verifies full capabilities and monotonic narrowing when the model route is restricted. */
    @Test
    void capabilitiesExposeFullProtocolCeilingAndIntersectModelRoute() {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();

        ModelCapabilities full = provider.capabilities(model(FULL_CAPABILITIES));
        assertThat(full.tools()).isTrue();
        assertThat(full.nativeJsonSchema()).isTrue();
        assertThat(full.nativeJsonSchemaWithTools()).isTrue();
        assertThat(full.namedToolChoice()).isTrue();
        assertThat(full.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT);
        assertThat(full.allowedMimeTypes())
                .contains("image/png", "application/pdf", "text/plain", "text/markdown",
                        "text/csv", "application/json");
        assertThat(full.attachmentLimits().maxFileBytes())
                .isEqualTo(AttachmentLimits.DEFAULT_MAX_FILE_BYTES);

        ModelCapabilities restricted = new ModelCapabilities(
                false,
                false,
                false,
                false,
                Set.of(MediaModality.TEXT, MediaModality.IMAGE),
                Set.of("image/png"),
                AttachmentLimits.defaults());
        ModelCapabilities narrowed = provider.capabilities(model(restricted));
        assertThat(narrowed.tools()).isFalse();
        assertThat(narrowed.nativeJsonSchema()).isFalse();
        assertThat(narrowed.nativeJsonSchemaWithTools()).isFalse();
        assertThat(narrowed.namedToolChoice()).isFalse();
        assertThat(narrowed.inputModalities())
                .containsExactlyInAnyOrder(MediaModality.TEXT, MediaModality.IMAGE);
        assertThat(narrowed.allowedMimeTypes()).containsExactly("image/png");
    }

    /** Verifies a single refund call waits for approval and summarizes the real result on turn two. */
    @Test
    void approvalSingleEmitsRefundToolCallThenSummarizesRealResult() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        String prompt = "演示一笔退款审批";
        CompletionRequest first = request(
                "run-approval-single", 0,
                List.of(UserMessage.text(prompt)),
                List.of(definition("refund_order"), definition("check_inventory")),
                null);

        AssistantMessage firstMessage = complete(provider, first);
        assertThat(firstMessage.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(firstMessage.toolCalls()).hasSize(1);
        ToolCall refund = firstMessage.toolCalls().getFirst();
        assertThat(refund.name()).isEqualTo("refund_order");
        assertThat(JsonMaps.getString(refund.arguments(), "orderId")).isEqualTo("ORD-20261221-1024");
        assertThat(refund.arguments().get("amount").toString()).contains("128");
        assertThat(JsonMaps.getString(refund.arguments(), "reason")).isEqualTo("商品运输破损");

        List<Message> secondMessages = List.of(
                UserMessage.text(prompt),
                ToolResultMessage.text(
                        refund.id(),
                        "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-20261221-1024\","
                                + "\"ledgerCountForOrder\":1}"));
        AssistantMessage second = complete(provider, request(
                "run-approval-single", 1, secondMessages, List.of(), null));
        assertThat(second.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(second.text()).contains("退款已获得批准并**真实执行一次**");
        assertThat(second.text()).contains("REFUNDED");

        List<Message> deniedMessages = List.of(
                UserMessage.text(prompt),
                ToolResultMessage.error(
                        refund.id(), "refund_order", "Tool call denied by reviewer"));
        AssistantMessage denied = complete(provider, request(
                "run-approval-single-denied", 1, deniedMessages, List.of(), null));
        assertThat(denied.text()).contains("未执行");
        assertThat(denied.text()).contains("保持 0 次记录");
    }

    /** Verifies one batch emits all three calls and preserves exact result order in the summary. */
    @Test
    void approvalBatchPreservesCallAndResultOrder() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        String prompt = "批量处理两笔退款";
        CompletionRequest first = request(
                "run-approval-batch", 0,
                List.of(UserMessage.text(prompt)),
                List.of(definition("check_inventory"), definition("refund_order")),
                null);

        AssistantMessage firstMessage = complete(provider, first);
        assertThat(firstMessage.stopReason()).isEqualTo(StopReason.TOOL_USE);
        List<ToolCall> calls = firstMessage.toolCalls();
        assertThat(calls).extracting(ToolCall::name)
                .containsExactly("check_inventory", "refund_order", "refund_order");
        assertThat(JsonMaps.getString(calls.get(0).arguments(), "orderId")).isEqualTo("ORD-1024");
        assertThat(JsonMaps.getString(calls.get(1).arguments(), "orderId")).isEqualTo("ORD-1024");
        assertThat(JsonMaps.getString(calls.get(1).arguments(), "reason")).isEqualTo("商品运输破损");
        assertThat(JsonMaps.getString(calls.get(2).arguments(), "orderId")).isEqualTo("ORD-1025");
        assertThat(JsonMaps.getString(calls.get(2).arguments(), "reason")).isEqualTo("重复下单");

        List<Message> secondMessages = List.of(
                UserMessage.text(prompt),
                ToolResultMessage.text(calls.get(0).id(), "check_inventory", "RESULT-A IN_STOCK"),
                ToolResultMessage.text(calls.get(1).id(), "refund_order", "RESULT-B REFUNDED"),
                ToolResultMessage.error(calls.get(2).id(), "refund_order", "RESULT-C DENIED"));
        AssistantMessage second = complete(provider, request(
                "run-approval-batch", 1, secondMessages, List.of(), null));
        String text = second.text();
        assertThat(second.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(text).contains("RESULT-A", "RESULT-B", "RESULT-C");
        assertThat(text.indexOf("RESULT-A")).isLessThan(text.indexOf("RESULT-B"));
        assertThat(text.indexOf("RESULT-B")).isLessThan(text.indexOf("RESULT-C"));
    }

    /** Verifies native schema runs reject the first candidate and succeed after real correction. */
    @Test
    void nativeStructuredOutputCorrectsInvalidFirstCandidate() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        List<ContractCase> cases = List.of(
                new ContractCase(
                        DemoOutputContracts.INCIDENT_REPORT.contract().id(),
                        DemoOutputContracts.INCIDENT_REPORT.contract().schema(),
                        "suggestions"),
                new ContractCase(
                        DemoOutputContracts.CODE_REVIEW.contract().id(),
                        DemoOutputContracts.CODE_REVIEW.contract().schema(),
                        "conclusion"),
                new ContractCase(
                        DemoOutputContracts.ORDER_ANALYSIS.contract().id(),
                        DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                        "risks"));
        for (ContractCase contractCase : cases) {
            String runId = "run-native-" + contractCase.id();
            ResponseFormat format = new ResponseFormat(contractCase.id(), contractCase.schema(), true);
            CompletionRequest first = request(
                    runId, 0, List.of(UserMessage.text("生成事件分析报告")), List.of(), format);
            AssistantMessage invalid = complete(provider, first);
            assertThat(invalid.stopReason()).isEqualTo(StopReason.STOP);
            Map<String, Object> invalidJson = CODEC.parseObject(invalid.text());
            assertThat(invalidJson.containsKey(contractCase.omittedField())).isFalse();

            List<Message> correctedMessages = List.of(
                    UserMessage.text("生成事件分析报告"),
                    UserMessage.text(
                            "{\"error\":\"OUTPUT_SCHEMA_VIOLATION\",\"violations\":["
                                    + "{\"path\":\"/" + contractCase.omittedField()
                                    + "\",\"code\":\"required\",\"message\":\"required field missing\"}]}"));
            AssistantMessage valid = complete(provider, request(
                    runId, 1, correctedMessages, List.of(), format));
            assertThat(valid.stopReason()).isEqualTo(StopReason.STOP);
            Map<String, Object> validJson = CODEC.parseObject(valid.text());
            assertThat(validJson.containsKey(contractCase.omittedField())).isTrue();
        }
    }

    /** Verifies the synthetic-tool structured strategy also retries with complete arguments. */
    @Test
    void syntheticToolStructuredOutputCorrectsInvalidSubmission() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        Map<String, Object> schema = DemoOutputContracts.INCIDENT_REPORT.contract().schema();
        ToolDefinition synthetic = new ToolDefinition(
                "ja_submit_output", "Submit final structured answer", schema);
        CompletionRequest first = request(
                "run-tool-fallback", 0,
                List.of(UserMessage.text("生成事件分析报告")),
                List.of(synthetic),
                null);

        AssistantMessage invalid = complete(provider, first);
        assertThat(invalid.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(invalid.toolCalls()).hasSize(1);
        ToolCall invalidCall = invalid.toolCalls().getFirst();
        assertThat(invalidCall.name()).isEqualTo("ja_submit_output");
        assertThat(invalidCall.arguments().containsKey("suggestions")).isFalse();

        List<Message> correctedMessages = List.of(
                UserMessage.text("生成事件分析报告"),
                UserMessage.text("{\"error\":\"OUTPUT_SCHEMA_VIOLATION\",\"violations\":[]}"));
        AssistantMessage valid = complete(provider, request(
                "run-tool-fallback", 1, correctedMessages, List.of(synthetic), null));
        assertThat(valid.stopReason()).isEqualTo(StopReason.TOOL_USE);
        ToolCall validCall = valid.toolCalls().getFirst();
        assertThat(validCall.name()).isEqualTo("ja_submit_output");
        assertThat(validCall.arguments().containsKey("suggestions")).isTrue();
        assertThat(JsonMaps.getString(validCall.arguments(), "title")).isNotBlank();
    }

    /** Verifies multimodal requests summarize each real materialized attachment accurately. */
    @Test
    void multimodalSummarizesRealAttachmentMetadata() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        UserMessage user = new UserMessage(List.of(
                TextContent.of("分析附件"),
                new ImageContent("iVBORw0KGgo=", "image/png"),
                new DocumentContent("JVBERi0=", "application/pdf", "report.pdf")));
        AssistantMessage message = complete(provider, request(
                "run-multimodal", 0, List.of(user), List.of(), null));

        assertThat(message.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(message.text())
                .contains("IMAGE")
                .contains("image/png")
                .contains("PDF")
                .contains("application/pdf")
                .contains("report.pdf");
    }

    /** Verifies subtask delegation emits backgroundSummary and reads the real subtask result. */
    @Test
    void subrunDelegatesThenReadsRealSubtaskResult() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        String prompt = "委派一个数据库分析任务";
        List<ToolDefinition> tools = List.of(
                definition("delegate_subtask"), definition("get_subtask_result"));
        AssistantMessage first = complete(provider, request(
                "run-subrun", 0, List.of(UserMessage.text(prompt)), tools, null));
        assertThat(first.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(first.toolCalls()).hasSize(1);
        ToolCall delegate = first.toolCalls().getFirst();
        assertThat(delegate.name()).isEqualTo("delegate_subtask");
        assertThat(JsonMaps.getString(delegate.arguments(), "task")).contains("数据库");
        assertThat(delegate.arguments().containsKey("backgroundSummary")).isTrue();

        List<Message> secondMessages = List.of(
                UserMessage.text(prompt),
                ToolResultMessage.text(
                        delegate.id(),
                        "delegate_subtask",
                        "{\"childSessionId\":\"child-1\",\"childRunId\":\"run-child-1\","
                                + "\"state\":\"RUNNING\"}"));
        AssistantMessage second = complete(provider, request(
                "run-subrun", 1, secondMessages, tools, null));
        assertThat(second.stopReason()).isEqualTo(StopReason.TOOL_USE);
        ToolCall poll = second.toolCalls().getFirst();
        assertThat(poll.name()).isEqualTo("get_subtask_result");
        assertThat(JsonMaps.getString(poll.arguments(), "childSessionId")).isEqualTo("child-1");
        assertThat(JsonMaps.getString(poll.arguments(), "childRunId")).isEqualTo("run-child-1");

        List<Message> thirdMessages = new ArrayList<>(secondMessages);
        thirdMessages.add(ToolResultMessage.text(
                poll.id(),
                "get_subtask_result",
                "{\"childSessionId\":\"child-1\",\"state\":\"COMPLETED\",\"summary\":\"ok\"}"));
        AssistantMessage third = complete(provider, request(
                "run-subrun", 2, thirdMessages, tools, null));
        assertThat(third.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(third.text()).contains("子任务协作结果").contains("child-1");
    }

    /** Verifies combined mode inspects attachments, runs approval tools, and returns valid JSON. */
    @Test
    void combinedRunsOrderToolsThenReturnsValidStructuredOutput() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        Map<String, Object> schema = DemoOutputContracts.ORDER_ANALYSIS.contract().schema();
        ResponseFormat format = new ResponseFormat(DemoOutputContracts.ORDER_ANALYSIS_ID, schema, true);
        List<ToolDefinition> tools = List.of(
                definition("check_inventory"), definition("refund_order"));
        UserMessage user = new UserMessage(List.of(
                TextContent.of("上传订单凭证并分析退款"),
                new ImageContent("iVBORw0KGgo=", "image/png")));
        CompletionRequest first = request(
                "run-combined", 0, List.of(user), tools, format);

        AssistantMessage firstMessage = complete(provider, first);
        assertThat(firstMessage.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(firstMessage.toolCalls()).extracting(ToolCall::name)
                .containsExactly("check_inventory", "refund_order");
        ToolCall inventoryCall = firstMessage.toolCalls().get(0);
        ToolCall refundCall = firstMessage.toolCalls().get(1);
        assertThat(JsonMaps.getString(inventoryCall.arguments(), "orderId"))
                .isEqualTo("ORD-20261221-1024");
        assertThat(JsonMaps.getString(refundCall.arguments(), "orderId"))
                .isEqualTo("ORD-20261221-1024");

        List<Message> secondMessages = List.of(
                user,
                ToolResultMessage.text(
                        inventoryCall.id(),
                        "check_inventory",
                        "{\"orderId\":\"ORD-20261221-1024\",\"status\":\"IN_STOCK\","
                                + "\"fulfillmentStatus\":\"READY_TO_SHIP\"}"),
                ToolResultMessage.text(
                        refundCall.id(),
                        "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-20261221-1024\","
                                + "\"amount\":\"128.00\"}"));
        AssistantMessage second = complete(provider, request(
                "run-combined", 1, secondMessages, tools, format));

        assertThat(second.stopReason()).isEqualTo(StopReason.STOP);
        Map<String, Object> output = CODEC.parseObject(second.text());
        assertThat(JsonMaps.getString(output, "orderId")).isEqualTo("ORD-20261221-1024");
        assertThat(JsonMaps.getString(output, "status")).isEqualTo("REFUND_APPROVED");
        assertThat(output.get("amount")).isNotNull();
        assertThat(output.get("risks")).isInstanceOf(List.class);
        assertThat((List<?>) output.get("risks")).isNotEmpty();
    }

    /** Verifies mid-run steer/follow-up guidance finishes LONG/INCIDENT/CALC without re-looping tools. */
    @Test
    void steerAndFollowUpDoNotReloopToolFirstScenarios() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        List<ToolDefinition> longTools = List.of(definition("batch_diagnostic_job"));
        String longPrompt = "长任务演示";

        List<Message> messages = new ArrayList<>(List.of(UserMessage.text(longPrompt)));
        AssistantMessage first = complete(provider, request("run-long-1", 0, messages, longTools, null));
        assertThat(first.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(first.toolCalls()).extracting(ToolCall::name).containsExactly("batch_diagnostic_job");

        messages.add(ToolResultMessage.text(
                first.toolCalls().getFirst().id(), "batch_diagnostic_job", "Batch completed 100%"));
        messages.add(UserMessage.text("改成简短摘要"));
        AssistantMessage steered = complete(provider, request("run-long-1", 1, messages, longTools, null));
        assertThat(steered.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(steered.toolCalls()).isEmpty();
        assertThat(steered.text()).contains("改成简短摘要").contains("Batch completed 100%");

        messages.add(UserMessage.text("补充回滚建议"));
        AssistantMessage followedUp = complete(provider, request("run-long-1", 2, messages, longTools, null));
        assertThat(followedUp.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(followedUp.toolCalls()).isEmpty();
        assertThat(followedUp.text()).contains("补充回滚建议");

        // A second fresh LONG run in the same multi-turn session must still execute batch_diagnostic_job.
        messages.add(UserMessage.text(longPrompt));
        AssistantMessage secondRun = complete(provider, request("run-long-2", 0, messages, longTools, null));
        assertThat(secondRun.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(secondRun.toolCalls()).extracting(ToolCall::name).containsExactly("batch_diagnostic_job");

        // Verify INCIDENT and CALC also terminate cleanly after mid-run guidance.
        for (String[] scenarioCase : new String[][] {
                {"run-incident-steer", "排查线上故障", "server_metrics", "优先看线程池"},
                {"run-calc-steer", "计算 (10 + 5) * 2", "calculate", "保留整数结果"}
        }) {
            List<Message> scenarioMessages = new ArrayList<>(List.of(UserMessage.text(scenarioCase[1])));
            AssistantMessage turn0 = complete(provider, request(scenarioCase[0], 0, scenarioMessages, List.of(), null));
            assertThat(turn0.stopReason()).isEqualTo(StopReason.TOOL_USE);
            scenarioMessages.add(ToolResultMessage.text(
                    turn0.toolCalls().getFirst().id(), scenarioCase[2], "real-tool-output"));
            scenarioMessages.add(UserMessage.text(scenarioCase[3]));
            AssistantMessage turn1 = complete(provider, request(scenarioCase[0], 1, scenarioMessages, List.of(), null));
            assertThat(turn1.stopReason()).isEqualTo(StopReason.STOP);
            assertThat(turn1.toolCalls()).isEmpty();
            assertThat(turn1.text()).contains(scenarioCase[3]);
        }
    }

    /** Verifies 3-arg stream delivers all events including Done synchronously to sink before result(). */
    @Test
    void modelEventSinkReceivesOrderedEventsIncludingDoneBeforeStreamCompletes() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        List<AssistantMessageEvent> sinkEvents = Collections.synchronizedList(new ArrayList<>());
        AtomicBoolean resultDoneWhenTerminalDelivered = new AtomicBoolean();
        AtomicReference<EventStream<AssistantMessageEvent, AssistantMessage>> streamRef =
                new AtomicReference<>();
        ModelEventSink sink = event -> {
            if (event instanceof AssistantMessageEvent.Done) {
                EventStream<AssistantMessageEvent, AssistantMessage> active = streamRef.get();
                resultDoneWhenTerminalDelivered.set(
                        active != null && active.result().toCompletableFuture().isDone());
            }
            sinkEvents.add(event);
        };
        CompletionRequest req = request(
                "run-sink-done", 0, List.of(UserMessage.text("你好")), List.of(), null);
        try (CancellationTokenSource cancellation = new CancellationTokenSource();
                EventStream<AssistantMessageEvent, AssistantMessage> stream =
                        provider.stream(req, cancellation, sink)) {
            streamRef.set(stream);
            AssistantMessage message = stream.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(message.stopReason()).isEqualTo(StopReason.STOP);
        }
        assertThat(sinkEvents).isNotEmpty();
        assertThat(sinkEvents.getFirst()).isInstanceOf(AssistantMessageEvent.Start.class);
        assertThat(sinkEvents.getLast()).isInstanceOf(AssistantMessageEvent.Done.class);
        assertThat(resultDoneWhenTerminalDelivered).isFalse();
    }

    /** Verifies pre-cancelled 3-arg stream delivers terminal Error to sink before failing result(). */
    @Test
    void modelEventSinkReceivesErrorBeforeStreamFails() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        List<AssistantMessageEvent> sinkEvents = Collections.synchronizedList(new ArrayList<>());
        AtomicBoolean resultDoneWhenErrorDelivered = new AtomicBoolean();
        AtomicReference<EventStream<AssistantMessageEvent, AssistantMessage>> streamRef =
                new AtomicReference<>();
        ModelEventSink sink = event -> {
            if (event instanceof AssistantMessageEvent.Error) {
                EventStream<AssistantMessageEvent, AssistantMessage> active = streamRef.get();
                resultDoneWhenErrorDelivered.set(
                        active != null && active.result().toCompletableFuture().isDone());
            }
            sinkEvents.add(event);
        };
        CompletionRequest req = request(
                "run-sink-error", 0, List.of(UserMessage.text("你好")), List.of(), null);
        try (CancellationTokenSource cancellation = new CancellationTokenSource()) {
            cancellation.cancel("test pre-cancel");
            try (EventStream<AssistantMessageEvent, AssistantMessage> stream =
                    provider.stream(req, cancellation, sink)) {
                streamRef.set(stream);
                assertThat(org.assertj.core.api.Assertions.catchThrowable(
                        () -> stream.result().toCompletableFuture().get(5, TimeUnit.SECONDS)))
                        .isNotNull();
            }
        }
        assertThat(sinkEvents).isNotEmpty();
        assertThat(sinkEvents.getLast()).isInstanceOf(AssistantMessageEvent.Error.class);
        assertThat(resultDoneWhenErrorDelivered).isFalse();
    }

    /** Verifies approval summaries emit schema-valid JSON when an OutputContract is active. */
    @Test
    void approvalSingleUnderStructuredContractEmitsValidJson() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        String prompt = "演示一笔退款审批";
        ResponseFormat format = new ResponseFormat(
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                true);
        List<Message> secondMessages = List.of(
                UserMessage.text(prompt),
                ToolResultMessage.text(
                        "demo-1-refund_order",
                        "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-20261221-1024\","
                                + "\"ledgerCountForOrder\":1}"));
        CompletionRequest second = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(secondMessages)
                .tools(List.of())
                .responseFormat(format)
                .metadata("runId", "run-approval-structured")
                .metadata("turnIndex", 1)
                .metadata("outputContractId", DemoOutputContracts.ORDER_ANALYSIS_ID)
                .build();

        AssistantMessage reply = complete(provider, second);
        assertThat(reply.stopReason()).isEqualTo(StopReason.STOP);
        Map<String, Object> parsed = new JacksonJsonCodec().parseObject(reply.text());
        assertThat(JsonMaps.getString(parsed, "orderId")).isEqualTo("ORD-20261221-1024");
    }

    /** Verifies batch refund structured output preserves ORD-1024 128.00 and quoted ORD-1025 68.00 with mixed outcomes. */
    @Test
    void batchRefundStructuredOutputPreservesExactStringAmountsAndMixedOutcomes() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        ResponseFormat format = new ResponseFormat(
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                true);
        ToolCall c1 = ToolCall.of("tc-1", "refund_order", JsonMaps.of(
                "orderId", "ORD-1024", "amount", "128.00", "reason", "破损"));
        ToolCall c2 = ToolCall.of("tc-2", "refund_order", JsonMaps.of(
                "orderId", "ORD-1025", "amount", "68.00", "reason", "重复下单"));
        AssistantMessage callsMsg = new AssistantMessage(
                List.of(c1, c2), "demo", "demo-sim", "demo-1", null,
                io.github.kongweiguang.ja.ai.model.Usage.ZERO, StopReason.TOOL_USE,
                null, java.time.Instant.now(), java.time.Duration.ZERO);

        // Both approved (quoted decimal string amount "68.00").
        List<Message> bothApproved = List.of(
                UserMessage.text("批量处理两笔退款"),
                callsMsg,
                ToolResultMessage.text("tc-1", "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-1024\",\"amount\":\"128.00\"}"),
                ToolResultMessage.text("tc-2", "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-1025\",\"amount\":\"68.00\"}"));
        AssistantMessage approvedReply = complete(provider, request(
                "run-batch-exact-approved", 1, bothApproved, List.of(), format));
        Map<String, Object> approvedJson = CODEC.parseObject(approvedReply.text());
        assertThat(JsonMaps.getString(approvedJson, "orderId")).isEqualTo("ORD-1024, ORD-1025");
        assertThat(JsonMaps.getString(approvedJson, "status")).isEqualTo("REFUND_APPROVED");
        assertThat(JsonMaps.toBigDecimal((Number) approvedJson.get("amount")))
                .isEqualByComparingTo("196.00");
        assertThat(approvedJson.get("risks").toString())
                .contains("ORD-1024")
                .contains("128.00")
                .contains("ORD-1025")
                .contains("68.00");

        // Mixed approval: ORD-1024 approved, ORD-1025 denied (no amount in error message).
        List<Message> mixed = List.of(
                UserMessage.text("批量处理两笔退款"),
                callsMsg,
                ToolResultMessage.text("tc-1", "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-1024\",\"amount\":\"128.00\"}"),
                ToolResultMessage.error("tc-2", "refund_order", "Denied by operator"));
        AssistantMessage mixedReply = complete(provider, request(
                "run-batch-exact-mixed", 1, mixed, List.of(), format));
        Map<String, Object> mixedJson = CODEC.parseObject(mixedReply.text());
        assertThat(JsonMaps.getString(mixedJson, "status")).isEqualTo("PARTIALLY_REFUNDED");
        assertThat(JsonMaps.toBigDecimal((Number) mixedJson.get("amount")))
                .isEqualByComparingTo("128.00");
        assertThat(mixedJson.get("risks").toString())
                .contains("ORD-1024")
                .contains("128.00")
                .contains("ORD-1025")
                .contains("68.00")
                .contains("退款未执行");

        // Single refund with quoted string amount "68.00" must never fall back to 128.00.
        List<Message> single68 = List.of(
                UserMessage.text("退款审批 ORD-1025"),
                ToolResultMessage.text("tc-s", "refund_order",
                        "{\"status\":\"REFUNDED\",\"orderId\":\"ORD-1025\",\"amount\":\"68.00\"}"));
        AssistantMessage single68Reply = complete(provider, request(
                "run-single-68", 1, single68, List.of(), format));
        Map<String, Object> single68Json = CODEC.parseObject(single68Reply.text());
        assertThat(JsonMaps.getString(single68Json, "orderId")).isEqualTo("ORD-1025");
        assertThat(JsonMaps.toBigDecimal((Number) single68Json.get("amount")))
                .isEqualByComparingTo("68.00");
    }

    /** Verifies SUBRUN ("独立子任务协作") keeps child delegation even with order-analysis contract active. */
    @Test
    void subrunShortcutUnderOrderAssistantTriggersDelegation() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        ResponseFormat orderFormat = new ResponseFormat(
                DemoOutputContracts.ORDER_ANALYSIS_ID,
                DemoOutputContracts.ORDER_ANALYSIS.contract().schema(),
                true);
        List<ToolDefinition> tools = List.of(
                definition("delegate_subtask"), definition("get_subtask_result"));
        CompletionRequest req = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(List.of(UserMessage.text("独立子任务协作：分析数据库索引风险")))
                .tools(tools)
                .responseFormat(orderFormat)
                .metadata("runId", "run-subrun-default-profile")
                .metadata("turnIndex", 0)
                .metadata("profileId", "order-assistant")
                .build();

        AssistantMessage first = complete(provider, req);
        assertThat(first.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(first.toolCalls()).extracting(ToolCall::name).containsExactly("delegate_subtask");
    }

    /** Verifies PAUSE_DEMO report renders actual tool outputs under both order-assistant and general-assistant. */
    @Test
    void pauseDemoReportRendersActualExecutedToolsWithoutMissingPlaceholders() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();

        // order-assistant fallback tools: query_order + check_inventory
        List<Message> orderMessages = List.of(
                UserMessage.text("暂停演示"),
                ToolResultMessage.text("tc-1", "query_order", "{\"orderId\":\"ORD-20261221-1024\",\"status\":\"PAID\"}"),
                ToolResultMessage.text("tc-2", "check_inventory", "{\"sku\":\"SKU-9\",\"available\":12}"));
        CompletionRequest orderReq = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(orderMessages)
                .tools(List.of(definition("query_order"), definition("check_inventory")))
                .metadata("runId", "run-pause-order")
                .metadata("turnIndex", 2)
                .metadata("profileId", "order-assistant")
                .build();
        AssistantMessage orderReport = complete(provider, orderReq);
        assertThat(orderReport.text())
                .contains("query_order")
                .contains("check_inventory")
                .contains("ORD-20261221-1024")
                .contains("SKU-9")
                .contains("1/2")
                .contains("2/2")
                .doesNotContain("(no result returned)");

        // general-assistant tools: system_time + server_metrics + calculate
        List<Message> generalMessages = List.of(
                UserMessage.text("暂停演示"),
                ToolResultMessage.text("tc-1", "system_time", "2026-12-29T10:00:00Z"),
                ToolResultMessage.text("tc-2", "server_metrics", "cpu=23%,mem=41%"),
                ToolResultMessage.text("tc-3", "calculate", "50"));
        CompletionRequest generalReq = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(generalMessages)
                .tools(List.of(definition("system_time"), definition("server_metrics"), definition("calculate")))
                .metadata("runId", "run-pause-general")
                .metadata("turnIndex", 3)
                .metadata("profileId", "general-assistant")
                .build();
        AssistantMessage generalReport = complete(provider, generalReq);
        assertThat(generalReport.text())
                .contains("system_time")
                .contains("server_metrics")
                .contains("calculate")
                .contains("cpu=23%")
                .contains("1/3")
                .contains("3/3")
                .doesNotContain("(no result returned)");
    }

    /** Verifies strict VERDICT parsing blocks REJECT, REVIEW_REQUIRED, missing, and conflicting verdicts. */
    @Test
    void validateRiskReviewBlocksNonPassAndEmitsExplicitVerdictFromChild() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        ToolResultMessage delegate = ToolResultMessage.text(
                "d-1", "delegate_subtask", "{\"childSessionId\":\"c-1\",\"childRunId\":\"cr-1\"}");

        ToolResultMessage pass = ToolResultMessage.text("w-1", "wait_subtasks",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\","
                        + "\"summaryText\":\"VERDICT: PASS\\n库存充足\"}]}");
        assertThat(provider.validateRiskReview(delegate, pass).passed()).isTrue();

        ToolResultMessage reviewRequired = ToolResultMessage.text("w-1", "wait_subtasks",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\","
                        + "\"summaryText\":\"VERDICT: REVIEW_REQUIRED\\n库存紧张需复核\"}]}");
        var rrResult = provider.validateRiskReview(delegate, reviewRequired);
        assertThat(rrResult.passed()).isFalse();
        assertThat(rrResult.verdict()).isEqualTo(DemoSimulatedProvider.RiskReviewVerdict.REVIEW_REQUIRED);
        assertThat(rrResult.blockReason()).contains("REVIEW_REQUIRED");

        ToolResultMessage reject = ToolResultMessage.text("w-1", "wait_subtasks",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\","
                        + "\"summaryText\":\"VERDICT: REJECT\\n高风险欺诈订单\"}]}");
        var rejectResult = provider.validateRiskReview(delegate, reject);
        assertThat(rejectResult.passed()).isFalse();
        assertThat(rejectResult.verdict()).isEqualTo(DemoSimulatedProvider.RiskReviewVerdict.REJECT);
        assertThat(rejectResult.blockReason()).contains("REJECT");

        ToolResultMessage missing = ToolResultMessage.text("w-1", "wait_subtasks",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\","
                        + "\"summaryText\":\"looks high risk, please check\"}]}");
        var missingResult = provider.validateRiskReview(delegate, missing);
        assertThat(missingResult.passed()).isFalse();
        assertThat(missingResult.blockReason()).contains("VERDICT");

        ToolResultMessage conflicting = ToolResultMessage.text("w-1", "wait_subtasks",
                "{\"timedOut\":false,\"outcomes\":[{\"childRunId\":\"cr-1\",\"state\":\"COMPLETED\","
                        + "\"summaryText\":\"VERDICT: PASS\\nVERDICT: REJECT\"}]}");
        assertThat(provider.validateRiskReview(delegate, conflicting).passed()).isFalse();

        // Simulated risk-reviewer child emits explicit VERDICT: REJECT when order evidence is high risk.
        CompletionRequest childReq = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(List.of(
                        UserMessage.text("核验订单 ORD-9999 的退款风险"),
                        ToolResultMessage.text("q-1", "query_order",
                                "{\"orderId\":\"ORD-9999\",\"riskLevel\":\"HIGH\"}")))
                .tools(List.of(definition("query_order"), definition("check_inventory")))
                .metadata("runId", "child-risk-1")
                .metadata("turnIndex", 1)
                .metadata("profileId", "risk-reviewer")
                .build();
        AssistantMessage childReply = complete(provider, childReq);
        assertThat(childReply.text()).startsWith("VERDICT: REJECT");
    }

    /** Verifies risk-reviewer refuses to emit PASS when both evidence tool results are absent. */
    @Test
    void riskReviewerReturnsReviewRequiredWhenBothEvidenceToolResultsAreAbsent() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();
        CompletionRequest noEvidenceWithoutOrderId = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(List.of(UserMessage.text("委派一个数据库分析任务")))
                .tools(List.of(definition("query_order"), definition("check_inventory")))
                .metadata("runId", "child-risk-no-evidence-1")
                .metadata("turnIndex", 0)
                .metadata("profileId", "risk-reviewer")
                .build();
        AssistantMessage replyWithoutOrder = complete(provider, noEvidenceWithoutOrderId);
        assertThat(replyWithoutOrder.text()).startsWith("VERDICT: REVIEW_REQUIRED");
        assertThat(replyWithoutOrder.text()).doesNotContain("VERDICT: PASS");
        assertThat(replyWithoutOrder.text()).contains("query_order", "check_inventory");

        CompletionRequest noEvidenceWithOrderId = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(List.of(UserMessage.text("核验订单 ORD-8888 风险")))
                .tools(List.of())
                .metadata("runId", "child-risk-no-evidence-2")
                .metadata("turnIndex", 1)
                .metadata("profileId", "risk-reviewer")
                .build();
        AssistantMessage replyWithOrder = complete(provider, noEvidenceWithOrderId);
        assertThat(replyWithOrder.text()).startsWith("VERDICT: REVIEW_REQUIRED");
        assertThat(replyWithOrder.text()).doesNotContain("VERDICT: PASS");
        assertThat(replyWithOrder.text()).contains("query_order", "check_inventory");
    }

    /**
     * Verifies {@code TOOL_SEARCH_DEMO} extracts caller-supplied invoice/ticket/tier tokens and
     * renders ONLY actually executed deferred tools without bogus {@code (no result returned)}
     * sections.
     */
    @Test
    void toolSearchDemoExtractsPromptTokensAndRendersOnlyCalledDeferredTools() throws Exception {
        DemoSimulatedProvider provider = new DemoSimulatedProvider();

        // Turn 1: discovers lookup_invoice via tool_search for natural invoice query.
        String invoicePrompt = "帮我查一下发票 INV-2026-9942";
        List<Message> messages = new ArrayList<>(List.of(UserMessage.text(invoicePrompt)));
        AssistantMessage turn1 = complete(provider, request(
                "run-ts-invoice", 0, messages, List.of(definition("tool_search")), null));
        assertThat(turn1.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(turn1.toolCalls()).extracting(ToolCall::name).containsExactly("tool_search");
        messages.add(ToolResultMessage.text(
                turn1.toolCalls().getFirst().id(),
                "tool_search",
                "Loaded 1 tool(s):\n- lookup_invoice: Look up invoice details"));

        // Turn 2: calls unlocked lookup_invoice with the extracted INV-2026-9942 token.
        AssistantMessage turn2 = complete(provider, request(
                "run-ts-invoice", 1, messages,
                List.of(definition("tool_search"), definition("lookup_invoice")), null));
        assertThat(turn2.stopReason()).isEqualTo(StopReason.TOOL_USE);
        assertThat(turn2.toolCalls()).extracting(ToolCall::name).containsExactly("lookup_invoice");
        assertThat(JsonMaps.getString(turn2.toolCalls().getFirst().arguments(), "invoiceId"))
                .isEqualTo("INV-2026-9942");
        messages.add(ToolResultMessage.text(
                turn2.toolCalls().getFirst().id(),
                "lookup_invoice",
                "{\"invoiceId\":\"INV-2026-9942\",\"status\":\"PAID\",\"total\":\"256.00\"}"));

        // Turn 3: report must contain ONLY tool_search + lookup_invoice and never "(no result returned)".
        AssistantMessage turn3 = complete(provider, request(
                "run-ts-invoice", 2, messages,
                List.of(definition("tool_search"), definition("lookup_invoice")), null));
        assertThat(turn3.stopReason()).isEqualTo(StopReason.STOP);
        assertThat(turn3.text())
                .contains("tool_search")
                .contains("lookup_invoice")
                .contains("INV-2026-9942")
                .doesNotContain("inspect_service_health")
                .doesNotContain("query_support_ticket")
                .doesNotContain("get_sla_policy")
                .doesNotContain("(no result returned)");

        // Ticket & SLA tier token extraction.
        AssistantMessage ticketCall = complete(provider, request(
                "run-ts-ticket", 1,
                List.of(UserMessage.text("查询客户工单 tkt-2026-7711")),
                List.of(definition("query_support_ticket")), null));
        assertThat(ticketCall.toolCalls()).extracting(ToolCall::name).containsExactly("query_support_ticket");
        assertThat(JsonMaps.getString(ticketCall.toolCalls().getFirst().arguments(), "ticketId"))
                .isEqualTo("TKT-2026-7711");

        AssistantMessage slaCall = complete(provider, request(
                "run-ts-sla", 1,
                List.of(UserMessage.text("查一下 gold 级别 SLA 政策")),
                List.of(definition("get_sla_policy")), null));
        assertThat(slaCall.toolCalls()).extracting(ToolCall::name).containsExactly("get_sla_policy");
        assertThat(JsonMaps.getString(slaCall.toolCalls().getFirst().arguments(), "tier"))
                .isEqualTo("GOLD");
    }

    /** Drains one provider stream to its terminal assistant message. */
    private static AssistantMessage complete(
            DemoSimulatedProvider provider, CompletionRequest request) throws Exception {
        try (CancellationTokenSource cancellation = new CancellationTokenSource();
                EventStream<AssistantMessageEvent, AssistantMessage> stream =
                        provider.stream(request, cancellation)) {
            return stream.result().toCompletableFuture().get(5, TimeUnit.SECONDS);
        }
    }

    /** Builds a completion request keyed to one simulated run and turn. */
    private static CompletionRequest request(
            String runId,
            int turn,
            List<Message> messages,
            List<ToolDefinition> tools,
            ResponseFormat format) {
        CompletionRequest.Builder builder = CompletionRequest.builder()
                .model(model(FULL_CAPABILITIES))
                .messages(messages)
                .tools(tools)
                .metadata("runId", runId)
                .metadata("turnIndex", turn);
        if (format != null) {
            builder.responseFormat(format);
        }
        return builder.build();
    }

    /** Builds a demo-route model reference with explicit declared capabilities. */
    private static ModelRef model(ModelCapabilities capabilities) {
        return new ModelRef(
                "demo",
                "demo-1",
                DemoSimulatedProvider.API,
                URI.create("http://localhost/demo-sim"),
                null,
                CompatibilityProfile.standard(),
                capabilities);
    }

    /** Builds a minimal tool definition sufficient for provider routing assertions. */
    private static ToolDefinition definition(String name) {
        return new ToolDefinition(
                name,
                "Demo tool " + name,
                JsonMaps.of("type", "object"));
    }

    /** Returns every default supported image and document MIME type. */
    private static Set<String> allMimeTypes() {
        LinkedHashSet<String> types = new LinkedHashSet<>(AttachmentLimits.DEFAULT_IMAGE_MIME_TYPES);
        types.addAll(AttachmentLimits.DEFAULT_DOCUMENT_MIME_TYPES);
        return Set.copyOf(types);
    }

    /** One structured-output contract case used by the correction test loop. */
    private record ContractCase(String id, Map<String, Object> schema, String omittedField) {
    }
}
