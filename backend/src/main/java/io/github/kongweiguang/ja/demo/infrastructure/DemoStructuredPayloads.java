/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.ai.json.JsonArray;
import io.github.kongweiguang.ja.ai.json.JsonBoolean;
import io.github.kongweiguang.ja.ai.json.JsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonNull;
import io.github.kongweiguang.ja.ai.json.JsonNumber;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.json.JsonString;
import io.github.kongweiguang.ja.ai.json.JsonValue;
import io.github.kongweiguang.ja.ai.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.model.AttachmentContent;
import io.github.kongweiguang.ja.ai.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.model.ContentBlock;
import io.github.kongweiguang.ja.ai.model.DocumentContent;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.Message;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ToolCall;
import io.github.kongweiguang.ja.ai.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Deterministic structured-output payloads and request inspection for the simulated provider.
 *
 * <p>The provider only simulates model output. This helper inspects the real materialized request
 * (contract schemas, correction diagnostics, attachments, and actual tool results) so every
 * structured response still flows through the framework's real validator and approval runtime.
 *
 * @author kongweiguang
 */
final class DemoStructuredPayloads {
    static final String INCIDENT_REPORT_ID = "incident-report";
    static final String CODE_REVIEW_ID = "code-review";
    static final String ORDER_ANALYSIS_ID = "order-analysis";
    static final String SYNTHETIC_TOOL = "ja_submit_output";
    static final String CORRECTION_MARKER = "OUTPUT_SCHEMA_VIOLATION";
    private static final Pattern ORDER_ID = Pattern.compile("ORD-[A-Za-z0-9-]+");
    private static final Pattern AMOUNT_FIELD =
            Pattern.compile("\"amount\"\\s*:\\s*\"?(-?\\d+(?:\\.\\d+)?)\"?");
    private static final JsonCodec CODEC = new JacksonJsonCodec();

    /** Prevents instantiation of this static helper. */
    private DemoStructuredPayloads() {
    }

    /** Returns whether a request carries any structured-output channel. */
    static boolean isStructured(CompletionRequest request) {
        return request.responseFormat() != null || hasSyntheticTool(request);
    }

    /** Returns whether the request exposes the synthetic fallback submission tool. */
    static boolean hasSyntheticTool(CompletionRequest request) {
        for (ToolDefinition tool : request.tools()) {
            if (SYNTHETIC_TOOL.equals(tool.name())) {
                return true;
            }
        }
        return false;
    }

    /** Returns whether any temporary correction diagnostic message is present. */
    static boolean hasCorrectionDiagnostic(List<Message> messages) {
        for (Message message : messages) {
            if (message instanceof UserMessage user
                    && textOf(user.content()).contains(CORRECTION_MARKER)) {
                return true;
            }
        }
        return false;
    }

    /** Finds the latest real user text while ignoring temporary correction diagnostics. */
    static String latestUserText(List<Message> messages) {
        for (int index = messages.size() - 1; index >= 0; index--) {
            if (messages.get(index) instanceof UserMessage user) {
                String text = textOf(user.content());
                if (!text.contains(CORRECTION_MARKER)) {
                    return text;
                }
            }
        }
        return "hello";
    }

    /** Returns whether the prompt asks for an order/refund workflow. */
    static boolean mentionsOrderOrRefund(String prompt) {
        String value = prompt == null ? "" : prompt.toLowerCase(Locale.ROOT);
        return value.contains("订单")
                || value.contains("退款")
                || value.contains("order")
                || value.contains("refund");
    }

    /** Collects every real attachment block carried by the request messages in order. */
    static List<ReceivedAttachment> attachments(CompletionRequest request) {
        List<ReceivedAttachment> result = new ArrayList<>();
        for (Message message : request.messages()) {
            for (ContentBlock block : contentBlocks(message)) {
                if (block instanceof AttachmentContent attachment) {
                    String fileName = attachment instanceof DocumentContent document
                            ? document.fileName()
                            : null;
                    result.add(new ReceivedAttachment(
                            attachment.modality(),
                            attachment.mimeType(),
                            fileName,
                            decodedBytes(attachment.base64Data())));
                }
            }
        }
        return result;
    }

    /** Returns tool results produced after the latest real user prompt of the current run. */
    static List<ToolResultMessage> currentToolResults(CompletionRequest request) {
        List<Message> messages = request.messages();
        int start = -1;
        for (int index = messages.size() - 1; index >= 0; index--) {
            if (messages.get(index) instanceof UserMessage user
                    && !textOf(user.content()).contains(CORRECTION_MARKER)) {
                start = index;
                break;
            }
        }
        List<ToolResultMessage> results = new ArrayList<>();
        for (int index = start + 1; index < messages.size(); index++) {
            if (messages.get(index) instanceof ToolResultMessage result) {
                results.add(result);
            }
        }
        return results;
    }

    /** Returns all current-run results matching {@code toolName} in exact execution order. */
    static List<ToolResultMessage> currentToolResultsByName(
            CompletionRequest request, String toolName) {
        List<ToolResultMessage> matches = new ArrayList<>();
        for (ToolResultMessage result : currentToolResults(request)) {
            if (toolName.equals(result.toolName())) {
                matches.add(result);
            }
        }
        return matches;
    }

    /** Returns the latest current-run result for one tool name, or {@code null}. */
    static ToolResultMessage lastCurrentToolResult(CompletionRequest request, String toolName) {
        List<ToolResultMessage> results = currentToolResults(request);
        for (int index = results.size() - 1; index >= 0; index--) {
            if (results.get(index).toolName().equals(toolName)) {
                return results.get(index);
            }
        }
        return null;
    }

    /** Infers the requested contract identity from response format, synthetic schema, or prompt. */
    static String contractId(CompletionRequest request) {
        if (request.responseFormat() != null) {
            String byName = contractByName(request.responseFormat().name());
            if (byName != null) {
                return byName;
            }
            String bySchema = contractBySchema(request.responseFormat().schema());
            if (bySchema != null) {
                return bySchema;
            }
        }
        for (ToolDefinition tool : request.tools()) {
            if (SYNTHETIC_TOOL.equals(tool.name())) {
                String bySchema = contractBySchema(tool.parameters());
                if (bySchema != null) {
                    return bySchema;
                }
            }
        }
        String prompt = latestUserText(request.messages()).toLowerCase(Locale.ROOT);
        if (prompt.contains("代码审查") || prompt.contains("code review")) {
            return CODE_REVIEW_ID;
        }
        if (prompt.contains("订单") || prompt.contains("order")) {
            return ORDER_ANALYSIS_ID;
        }
        if (prompt.contains("事件") || prompt.contains("故障") || prompt.contains("incident")) {
            return INCIDENT_REPORT_ID;
        }
        return null;
    }

    /** Builds an intentionally invalid candidate missing a required schema field. */
    static JsonObject invalidPayload(CompletionRequest request) {
        String contractId = contractId(request);
        if (INCIDENT_REPORT_ID.equals(contractId)) {
            return JsonObject.builder()
                    .put("title", "订单服务间歇性超时事件分析")
                    .put("severity", "high")
                    .put("findings", strings(
                            "支付回调延迟升高",
                            "连接池等待队列增长"))
                    .build();
        }
        if (CODE_REVIEW_ID.equals(contractId)) {
            return JsonObject.builder()
                    .put("issues", strings(
                            "支付回调处理缺少幂等校验",
                            "异常重试未设置上限"))
                    .put("improvements", strings(
                            "以订单号作为幂等键去重",
                            "增加有限重试与告警"))
                    .build();
        }
        if (ORDER_ANALYSIS_ID.equals(contractId)) {
            return JsonObject.builder()
                    .put("orderId", "ORD-20261221-1024")
                    .put("status", "PENDING_REVIEW")
                    .put("amount", JsonNumber.of(new BigDecimal("128.00")))
                    .build();
        }
        JsonObject schema = contractSchema(request);
        return withoutFirstRequired(schemaPlaceholder(schema), schema);
    }

    /** Builds a complete schema-valid payload for the requested contract. */
    static JsonObject validPayload(CompletionRequest request) {
        String contractId = contractId(request);
        if (INCIDENT_REPORT_ID.equals(contractId)) {
            return JsonObject.builder()
                    .put("title", "线上订单服务事件分析报告")
                    .put("severity", "high")
                    .put("findings", strings(
                            "结构化输出首次候选缺少必需字段，框架已触发有限纠正",
                            "真实工具与附件内容已通过框架边界完成校验"))
                    .put("suggestions", strings(
                            "保留纠正诊断并补齐合同要求的全部字段",
                            "在发布前复验结构化合同与工具审批闭环"))
                    .build();
        }
        if (CODE_REVIEW_ID.equals(contractId)) {
            return JsonObject.builder()
                    .put("issues", strings(
                            "支付回调处理缺少幂等校验",
                            "异常重试未设置上限"))
                    .put("improvements", strings(
                            "以订单号作为幂等键去重",
                            "增加有限重试与告警"))
                    .put("conclusion", "存在中风险问题，建议修复后合并")
                    .build();
        }
        if (ORDER_ANALYSIS_ID.equals(contractId)) {
            return orderAnalysisPayload(request);
        }
        return schemaPlaceholder(contractSchema(request));
    }

    /**
     * Builds a schema-valid {@code OrderAnalysis} payload explicitly recording why {@code
     * refund_order} was blocked before approval or execution.
     */
    static JsonObject blockedOrderAnalysisPayload(
            CompletionRequest request, String status, String blockReason, String refundMethod) {
        ToolResultMessage inventory = lastCurrentToolResult(request, "check_inventory");
        ToolResultMessage order = lastCurrentToolResult(request, "query_order");
        String prompt = latestUserText(request.messages());
        String orderId = firstOrderId(order, inventory, prompt, "ORD-20261221-1024");
        BigDecimal amount = amountOf(order, BigDecimal.ZERO);
        List<String> risks = new ArrayList<>();
        risks.add(blockReason);
        if (refundMethod != null && !refundMethod.isBlank()) {
            risks.add("退款方式：" + refundMethod);
        }
        appendInventoryRisks(inventory, risks);
        return JsonObject.builder()
                .put("orderId", orderId)
                .put("status", status)
                .put("amount", JsonNumber.of(amount))
                .put("risks", strings(risks))
                .build();
    }

    /**
     * Builds an order analysis payload from actual current-run tool results and attachments.
     *
     * <p>Never fabricates a hard-coded monetary amount when real refund evidence exists, and
     * summarizes every refund call individually so batch scenarios preserve exact amounts and mixed
     * approval outcomes.
     */
    private static JsonObject orderAnalysisPayload(CompletionRequest request) {
        List<ToolResultMessage> refunds = currentToolResultsByName(request, "refund_order");
        ToolResultMessage inventory = lastCurrentToolResult(request, "check_inventory");
        ToolResultMessage order = lastCurrentToolResult(request, "query_order");
        ToolResultMessage ask = lastCurrentToolResult(request, "ask_user");
        String prompt = latestUserText(request.messages());

        List<String> risks = new ArrayList<>();
        String status;
        String orderId;
        BigDecimal amount;
        ToolResultMessage lastRefund = refunds.isEmpty() ? null : refunds.getLast();

        if (refunds.isEmpty()) {
            orderId = firstOrderId(order, inventory, prompt, "ORD-20261221-1024");
            amount = amountOf(order, BigDecimal.ZERO);
            status = "PENDING_REVIEW";
            risks.add("尚未收到退款审批执行结果，需人工复核订单与凭证");
        } else if (refunds.size() == 1) {
            ToolResultMessage refund = refunds.getFirst();
            JsonObject callArgs = findToolCallArguments(request, refund.toolCallId());
            orderId = resolveRefundOrderId(refund, callArgs, inventory, prompt, "ORD-20261221-1024");
            BigDecimal parsedAmount = resolveRefundAmount(refund, callArgs);
            amount = parsedAmount != null ? parsedAmount : BigDecimal.ZERO;
            if (refund.isError()) {
                status = "REFUND_NOT_EXECUTED";
                risks.add(formatRefundOutcome(orderId, parsedAmount, false, toolText(refund)));
            } else {
                status = "REFUND_APPROVED";
                risks.add(formatRefundOutcome(orderId, parsedAmount, true, toolText(refund)));
            }
        } else {
            Set<String> orderIds = new LinkedHashSet<>();
            BigDecimal approvedTotal = BigDecimal.ZERO;
            int approvedCount = 0;
            int failedCount = 0;
            for (ToolResultMessage refund : refunds) {
                JsonObject callArgs = findToolCallArguments(request, refund.toolCallId());
                String itemOrderId = resolveRefundOrderId(refund, callArgs, null, null, "UNKNOWN");
                orderIds.add(itemOrderId);
                BigDecimal itemAmount = resolveRefundAmount(refund, callArgs);
                boolean approved = !refund.isError();
                if (approved) {
                    approvedCount++;
                    if (itemAmount != null) {
                        approvedTotal = approvedTotal.add(itemAmount);
                    }
                } else {
                    failedCount++;
                }
                risks.add(formatRefundOutcome(itemOrderId, itemAmount, approved, toolText(refund)));
            }
            orderId = String.join(", ", orderIds);
            amount = approvedCount > 0 ? approvedTotal : BigDecimal.ZERO;
            if (failedCount == 0) {
                status = "REFUND_APPROVED";
            } else if (approvedCount == 0) {
                status = "REFUND_NOT_EXECUTED";
            } else {
                status = "PARTIALLY_REFUNDED";
            }
        }

        String refundMethod = refundMethodOf(lastRefund, ask);
        if (refundMethod != null && !refundMethod.isBlank()) {
            risks.add("退款方式：" + refundMethod);
        }
        appendInventoryRisks(inventory, risks);
        int attachmentCount = attachments(request).size();
        if (attachmentCount > 0) {
            risks.add("已核对 " + attachmentCount + " 个订单凭证附件");
        }
        if (risks.isEmpty()) {
            risks.add("未发现额外风险");
        }
        return JsonObject.builder()
                .put("orderId", orderId)
                .put("status", status)
                .put("amount", JsonNumber.of(amount))
                .put("risks", strings(risks))
                .build();
    }

    /** Formats one refund item outcome with exact CNY decimal precision when known. */
    private static String formatRefundOutcome(
            String orderId, BigDecimal amount, boolean approved, String rawText) {
        if (approved) {
            return amount != null
                    ? orderId + "：已批准并执行退款 ¥" + amount.toPlainString()
                    : orderId + "：退款已按真实审批结果执行并写入账本";
        }
        String amountNote = amount != null ? "（申请金额 ¥" + amount.toPlainString() + "）" : "";
        return orderId + "：退款未执行" + amountNote + "：" + clip(rawText, 120);
    }

    /** Resolves an order identifier from refund result JSON, original call args, inventory, or prompt. */
    private static String resolveRefundOrderId(
            ToolResultMessage refund,
            JsonObject callArgs,
            ToolResultMessage inventory,
            String prompt,
            String fallback) {
        if (refund != null) {
            String fromResult = jsonString(toolText(refund), "orderId");
            if (fromResult != null && !fromResult.isBlank()) {
                return fromResult;
            }
        }
        String fromArgs = callArgs == null ? null : callArgs.getString("orderId");
        if (fromArgs != null && !fromArgs.isBlank()) {
            return fromArgs;
        }
        return firstOrderId(refund, inventory, prompt, fallback);
    }

    /** Resolves the exact positive refund amount from result JSON first, then original call args. */
    private static BigDecimal resolveRefundAmount(ToolResultMessage refund, JsonObject callArgs) {
        BigDecimal fromResult = parseExactAmount(refund);
        if (fromResult != null) {
            return fromResult;
        }
        if (callArgs != null) {
            return parseAmountValue(callArgs.get("amount"));
        }
        return null;
    }

    /** Finds the originating {@link ToolCall} arguments matching {@code toolCallId}, if present. */
    private static JsonObject findToolCallArguments(CompletionRequest request, String toolCallId) {
        if (toolCallId == null || toolCallId.isBlank()) {
            return null;
        }
        List<Message> messages = request.messages();
        for (int index = messages.size() - 1; index >= 0; index--) {
            if (messages.get(index) instanceof AssistantMessage assistant) {
                for (ToolCall call : assistant.toolCalls()) {
                    if (toolCallId.equals(call.id())) {
                        return call.arguments();
                    }
                }
            }
        }
        return null;
    }

    /** Appends real inventory and fulfillment status observations to an order analysis risk list. */
    private static void appendInventoryRisks(ToolResultMessage inventory, List<String> risks) {
        if (inventory == null) {
            risks.add("尚未获取仓库库存结果");
        } else if (inventory.isError()) {
            risks.add("库存查询失败：" + clip(toolText(inventory), 100));
        } else {
            String inventoryText = toolText(inventory);
            String inventoryStatus = jsonString(inventoryText, "status");
            String fulfillmentStatus = jsonString(inventoryText, "fulfillmentStatus");
            risks.add("库存状态：" + (inventoryStatus == null ? "UNKNOWN" : inventoryStatus)
                    + "，履约状态："
                    + (fulfillmentStatus == null ? "UNKNOWN" : fulfillmentStatus));
            if ("OUT_OF_STOCK".equals(inventoryStatus)) {
                risks.add("库存不足，履约可能延迟");
            }
        }
    }

    /** Extracts {@code refundMethod} from the refund result first, then the {@code ask_user} result. */
    private static String refundMethodOf(ToolResultMessage refund, ToolResultMessage ask) {
        if (refund != null && !refund.isError()) {
            String method = jsonString(toolText(refund), "refundMethod");
            if (method != null && !method.isBlank()) {
                return method;
            }
        }
        if (ask != null && !ask.isError()) {
            String method = jsonString(toolText(ask), "refundMethod");
            if (method != null && !method.isBlank()) {
                return method;
            }
        }
        return null;
    }

    /** Resolves the contract schema from responseFormat or synthetic tool when present. */
    private static JsonObject contractSchema(CompletionRequest request) {
        if (request.responseFormat() != null) {
            return request.responseFormat().schema();
        }
        for (ToolDefinition tool : request.tools()) {
            if (SYNTHETIC_TOOL.equals(tool.name())) {
                return tool.parameters();
            }
        }
        return null;
    }

    /** Matches a contract identity by exact or prefixed format name. */
    private static String contractByName(String name) {
        if (name == null) {
            return null;
        }
        if (name.contains(ORDER_ANALYSIS_ID) || name.contains("order_analysis")) {
            return ORDER_ANALYSIS_ID;
        }
        if (name.contains(CODE_REVIEW_ID) || name.contains("code_review")) {
            return CODE_REVIEW_ID;
        }
        if (name.contains(INCIDENT_REPORT_ID) || name.contains("incident_report")) {
            return INCIDENT_REPORT_ID;
        }
        return null;
    }

    /** Matches one of the built-in contracts by its unique required property shape. */
    private static String contractBySchema(JsonObject schema) {
        if (schema == null) {
            return null;
        }
        JsonObject properties = schema.getObject("properties");
        if (properties == null) {
            return null;
        }
        if (properties.containsKey("orderId") && properties.containsKey("risks")) {
            return ORDER_ANALYSIS_ID;
        }
        if (properties.containsKey("issues") && properties.containsKey("improvements")) {
            return CODE_REVIEW_ID;
        }
        if (properties.containsKey("findings") && properties.containsKey("suggestions")) {
            return INCIDENT_REPORT_ID;
        }
        return null;
    }

    /** Extracts the first order identifier found in tool results or the prompt. */
    private static String firstOrderId(
            ToolResultMessage refund,
            ToolResultMessage inventory,
            String prompt,
            String fallback) {
        if (refund != null) {
            JsonObject parsed = parseObject(toolText(refund));
            if (parsed != null && parsed.getString("orderId") != null) {
                return parsed.getString("orderId");
            }
        }
        if (inventory != null) {
            JsonObject parsed = parseObject(toolText(inventory));
            if (parsed != null && parsed.getString("orderId") != null) {
                return parsed.getString("orderId");
            }
        }
        String combined = (refund == null ? "" : toolText(refund))
                + " "
                + (inventory == null ? "" : toolText(inventory))
                + " "
                + (prompt == null ? "" : prompt);
        Matcher matcher = ORDER_ID.matcher(combined);
        if (matcher.find()) {
            return matcher.group();
        }
        return fallback;
    }

    /** Extracts a positive refund amount from real result JSON (number or quoted decimal string). */
    static BigDecimal amountOf(ToolResultMessage refund, BigDecimal fallback) {
        BigDecimal parsed = parseExactAmount(refund);
        return parsed != null ? parsed : fallback;
    }

    /**
     * Parses a positive decimal amount from either a JSON number or a quoted JSON string inside a
     * tool result, returning {@code null} when no valid positive amount is present.
     */
    static BigDecimal parseExactAmount(ToolResultMessage refund) {
        if (refund == null) {
            return null;
        }
        String text = toolText(refund);
        JsonObject parsed = parseObject(text);
        if (parsed != null) {
            BigDecimal fromField = parseAmountValue(parsed.get("amount"));
            if (fromField != null) {
                return fromField;
            }
        }
        Matcher matcher = AMOUNT_FIELD.matcher(text);
        if (matcher.find()) {
            return parsePositiveDecimal(matcher.group(1));
        }
        return null;
    }

    /** Parses a positive exact {@link BigDecimal} from either {@link JsonNumber} or {@link JsonString}. */
    private static BigDecimal parseAmountValue(JsonValue value) {
        if (value instanceof JsonNumber number && number.value().signum() > 0) {
            return number.value();
        }
        if (value instanceof JsonString string) {
            return parsePositiveDecimal(string.value());
        }
        return null;
    }

    /** Parses a trimmed decimal string and returns it only when strictly positive. */
    private static BigDecimal parsePositiveDecimal(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            BigDecimal parsed = new BigDecimal(raw.strip());
            return parsed.signum() > 0 ? parsed : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    /** Reads one string field from a JSON tool-result text without throwing on errors. */
    private static String jsonString(String text, String field) {
        JsonObject parsed = parseObject(text);
        if (parsed == null) {
            return null;
        }
        try {
            return parsed.getString(field);
        } catch (RuntimeException error) {
            return null;
        }
    }

    /** Parses a tool result JSON object when the result is structured confirmation text. */
    private static JsonObject parseObject(String text) {
        if (text == null || text.isBlank() || !text.stripLeading().startsWith("{")) {
            return null;
        }
        try {
            return CODEC.parseObject(text);
        } catch (RuntimeException error) {
            return null;
        }
    }

    /** Generates a valid placeholder object from an arbitrary closed JSON Schema. */
    private static JsonObject schemaPlaceholder(JsonObject schema) {
        if (schema == null) {
            return JsonObject.empty();
        }
        JsonObject properties = schema.getObject("properties");
        if (properties == null) {
            return JsonObject.empty();
        }
        JsonObject.Builder builder = JsonObject.builder();
        for (Map.Entry<String, JsonValue> entry : properties.values().entrySet()) {
            if (entry.getValue() instanceof JsonObject propertySchema) {
                builder.put(entry.getKey(), placeholderFor(propertySchema));
            }
        }
        return builder.build();
    }

    /** Produces one type-compatible placeholder value for a JSON Schema node. */
    private static JsonValue placeholderFor(JsonObject schema) {
        String type = schema.getString("type");
        if (type == null) {
            return new JsonString("demo");
        }
        return switch (type) {
            case "string" -> new JsonString("demo");
            case "number" -> JsonNumber.of(BigDecimal.ONE);
            case "integer" -> new JsonNumber(1L);
            case "boolean" -> JsonBoolean.of(true);
            case "null" -> JsonNull.INSTANCE;
            case "array" -> {
                JsonObject items = schema.getObject("items");
                yield JsonArray.of(items == null ? new JsonString("demo") : placeholderFor(items));
            }
            case "object" -> schemaPlaceholder(schema);
            default -> new JsonString("demo");
        };
    }

    /** Removes the first required field so schema validation reports a real missing-field violation. */
    private static JsonObject withoutFirstRequired(JsonObject placeholder, JsonObject schema) {
        String remove = null;
        if (schema != null) {
            JsonArray required = schema.getArray("required");
            if (required != null
                    && required.size() > 0
                    && required.get(0) instanceof JsonString name) {
                remove = name.value();
            }
        }
        if (remove == null) {
            if (placeholder.fields().isEmpty()) {
                return placeholder;
            }
            remove = placeholder.fields().keySet().iterator().next();
        }
        JsonObject.Builder builder = JsonObject.builder();
        for (Map.Entry<String, JsonValue> entry : placeholder.fields().entrySet()) {
            if (!entry.getKey().equals(remove)) {
                builder.put(entry.getKey(), entry.getValue());
            }
        }
        return builder.build();
    }

    /** Builds a JSON string array from ordered text values. */
    private static JsonArray strings(String... values) {
        List<JsonValue> items = new ArrayList<>(values.length);
        for (String value : values) {
            items.add(new JsonString(value));
        }
        return JsonArray.of(items);
    }

    /** Builds a JSON string array from ordered text values. */
    private static JsonArray strings(List<String> values) {
        List<JsonValue> items = new ArrayList<>(values.size());
        for (String value : values) {
            items.add(new JsonString(value));
        }
        return JsonArray.of(items);
    }

    /** Returns visible text blocks concatenated in order. */
    private static String toolText(ToolResultMessage result) {
        return textOf(result.content());
    }

    /** Concatenates only visible text blocks. */
    private static String textOf(List<ContentBlock> content) {
        StringBuilder text = new StringBuilder();
        for (ContentBlock block : content) {
            if (block instanceof TextContent visible) {
                text.append(visible.text());
            }
        }
        return text.toString();
    }

    /** Returns content blocks for the concrete message variants that can carry attachments. */
    private static List<ContentBlock> contentBlocks(Message message) {
        if (message instanceof UserMessage user) {
            return user.content();
        }
        if (message instanceof AssistantMessage assistant) {
            return assistant.content();
        }
        if (message instanceof ToolResultMessage tool) {
            return tool.content();
        }
        return List.of();
    }

    /** Computes decoded byte length from padded base64 without allocating decoded arrays. */
    private static long decodedBytes(String base64Data) {
        if (base64Data == null) {
            return 0L;
        }
        int length = base64Data.length();
        int padding = 0;
        if (length >= 2 && base64Data.charAt(length - 1) == '=') {
            padding++;
        }
        if (length >= 2 && base64Data.charAt(length - 2) == '=') {
            padding++;
        }
        return Math.max(0L, (long) (length / 4) * 3 - padding);
    }

    /** Clips text by code point for bounded risk summaries. */
    private static String clip(String value, int maximum) {
        String safe = value == null ? "" : value;
        if (safe.codePointCount(0, safe.length()) <= maximum) {
            return safe;
        }
        return safe.substring(0, safe.offsetByCodePoints(0, maximum)) + "…";
    }

    /**
     * One materialized attachment observed in a real completion request.
     *
     * @param modality attachment modality derived from the content block
     * @param mimeType normalized MIME type
     * @param fileName safe document file name, or {@code null} for inline images
     * @param decodedBytes decoded payload size estimate
     * @author kongweiguang
     */
    record ReceivedAttachment(
            MediaModality modality, String mimeType, String fileName, long decodedBytes) {
    }
}
