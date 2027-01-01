/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.ai.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.model.ContentBlock;
import io.github.kongweiguang.ja.ai.model.Message;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import java.util.ArrayList;
import java.util.List;

/**
 * Pure Markdown report renderer driven by actual tool results and conversation history.
 *
 * <p>This class contains no streaming or cancellation state. Keeping reports separate from the
 * provider makes their bounded output and steering behavior independently reviewable.
 *
 * @author kongweiguang
 */
final class DemoReportRenderer {
    /** Prevents instantiation of this static renderer. */
    private DemoReportRenderer() {
    }

    /** Builds the second-turn Markdown from actual tool results and the immutable script snapshot. */
    static String render(
            CompletionRequest request,
            DemoScenario scenario,
            String latestUserText,
            String guidance,
            String originalPrompt) {
        return switch (scenario) {
            case ORDER_REFUND_FLAGSHIP -> orderRefundFlagshipReport(request, guidance);
            case INCIDENT -> incidentReport(request, guidance);
            case CALC -> calculationReport(request, originalPrompt, guidance);
            case LONG -> longTaskReport(request, guidance);
            case GENERAL -> generalReport(request, latestUserText, guidance);
            case APPROVAL_SINGLE -> approvalSingleReport(request, guidance, false);
            case APPROVAL_EXPIRY -> approvalSingleReport(request, guidance, true);
            case APPROVAL_BATCH -> approvalBatchReport(request, guidance);
            case STRUCTURED_RETRY -> generalReport(request, latestUserText, guidance);
            case MULTIMODAL -> multimodalReport(request, guidance);
            case SUBRUN -> subrunReport(request, guidance);
            case COMBINED -> combinedReport(request, guidance);
            case EXTERNAL_TOOL -> externalToolReport(request, guidance);
            case LARGE_OUTPUT -> largeOutputReport(request, guidance);
            case PAUSE_DEMO -> pauseDemoReport(request, guidance);
            case GUARDRAIL_DEMO -> generalReport(request, latestUserText, guidance);
            case TOOL_SEARCH_DEMO -> toolSearchDemoReport(request, guidance);
        };
    }

    /**
     * Summarizes the {@code tool_search} discovery call and only the deferred tools that actually
     * executed in the current turn, avoiding bogus {@code (no result returned)} sections.
     */
    private static String toolSearchDemoReport(CompletionRequest request, String guidance) {
        StringBuilder report = new StringBuilder()
                .append("## 延迟工具按需检索与执行结果\n\n");
        int sectionIndex = 1;
        ToolResultMessage searchResult =
                DemoStructuredPayloads.lastCurrentToolResult(request, "tool_search");
        if (searchResult != null) {
            report.append("### ").append(sectionIndex++)
                    .append(". `tool_search` 动态发现结果\n\n```text\n")
                    .append(fenceSafe(toolResultText(searchResult), 800))
                    .append("\n```\n\n");
        }
        String[] deferredNames = {
                "lookup_invoice", "inspect_service_health", "query_support_ticket", "get_sla_policy"
        };
        boolean anyDeferred = false;
        for (String name : deferredNames) {
            ToolResultMessage result = DemoStructuredPayloads.lastCurrentToolResult(request, name);
            if (result != null) {
                anyDeferred = true;
                report.append("### ").append(sectionIndex++)
                        .append(". 动态解锁工具 `").append(name).append("` 执行结果\n\n```json\n")
                        .append(fenceSafe(toolResultText(result), 1_200))
                        .append("\n```\n\n");
            }
        }
        if (searchResult == null && !anyDeferred) {
            report.append("当前运行未触发延迟工具检索或执行。\n");
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Summarizes the real client-returned browser context from {@code browser_capture_context}. */
    private static String externalToolReport(CompletionRequest request, String guidance) {
        ToolResultMessage result = DemoStructuredPayloads.lastCurrentToolResult(
                request, "browser_capture_context");
        StringBuilder report = new StringBuilder()
                .append("## 客户端浏览器上下文采集结果\n\n");
        if (result == null) {
            report.append("未收到 `browser_capture_context` 的客户端回传结果。\n");
        } else if (result.isError()) {
            report.append("客户端工具执行返回错误：\n\n```text\n")
                    .append(fenceSafe(toolResultText(result), 900))
                    .append("\n```\n");
        } else {
            report.append("已通过 `EXTERNAL_CALL` 挂起并成功接收浏览器回传的真实上下文：\n\n```text\n")
                    .append(fenceSafe(toolResultText(result), 1_400))
                    .append("\n```\n");
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Summarizes an offloaded large report preview and points operators to the paged viewer. */
    private static String largeOutputReport(CompletionRequest request, String guidance) {
        String preview = toolText(request, "generate_large_report");
        String outputId = extractOutputId(preview);
        StringBuilder report = new StringBuilder()
                .append("## 大日志输出卸载摘要\n\n");
        if (outputId != null) {
            report.append("- **已卸载 outputId**：`").append(outputId).append("`\n")
                    .append("- **查看方式**：请在工具输出卡片中点击分页查看或关键字搜索完整日志。\n\n");
        } else {
            report.append("当前环境未触发卸载引用（可能阈值较大或未启用 offload）。\n\n");
        }
        report.append("### 预览片段\n\n```text\n")
                .append(fenceSafe(preview, 1_200))
                .append("\n```\n");
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Summarizes the completed multi-stage pause/resume diagnostic run from actual tool outputs. */
    private static String pauseDemoReport(CompletionRequest request, String guidance) {
        List<ToolResultMessage> results = DemoStructuredPayloads.currentToolResults(request);
        StringBuilder report = new StringBuilder()
                .append("## 暂停与恢复演示完成\n\n")
                .append("| 阶段 | 工具 | 状态 | 结果摘要 |\n")
                .append("| --- | --- | --- | --- |\n");
        if (results.isEmpty()) {
            report.append("| - | - | 无结果 | 当前运行未执行诊断工具 |\n");
        } else {
            int total = results.size();
            for (int i = 0; i < total; i++) {
                ToolResultMessage result = results.get(i);
                report.append("| ").append(i + 1).append('/').append(total)
                        .append(" | `").append(result.toolName()).append("` | ")
                        .append(result.isError() ? "失败" : "已完成")
                        .append(" | ").append(tableCell(toolResultText(result), 140))
                        .append(" |\n");
            }
        }
        report.append("\n所有安全边界检查点均已通过，如需再次演示可发送“暂停演示”。\n");
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Extracts the {@code outputId=...} token from an offloaded preview pointer if present. */
    private static String extractOutputId(String text) {
        if (text == null) {
            return null;
        }
        int start = text.indexOf("outputId=");
        if (start < 0) {
            return null;
        }
        int valueStart = start + "outputId=".length();
        int end = valueStart;
        while (end < text.length()) {
            char ch = text.charAt(end);
            if (ch == ',' || ch == ';' || ch == ']' || Character.isWhitespace(ch)) {
                break;
            }
            end++;
        }
        String candidate = text.substring(valueStart, end).strip();
        return candidate.isEmpty() ? null : candidate;
    }

    /** Renders the flagship end-to-end order refund analysis report from real tool outputs. */
    private static String orderRefundFlagshipReport(CompletionRequest request, String guidance) {
        List<ToolResultMessage> results = DemoStructuredPayloads.currentToolResults(request);
        StringBuilder report = new StringBuilder()
                .append("## 订单退款分析报告\n\n")
                .append("以下结论基于本次运行的真实工具结果、交互补充、风险子任务与退款账本记录：\n\n");
        if (results.isEmpty()) {
            report.append("当前没有工具执行结果。\n");
        } else {
            report.append("| 顺序 | 工具 | 状态 | 结果摘要 |\n")
                    .append("| --- | --- | --- | --- |\n");
            int order = 1;
            for (ToolResultMessage result : results) {
                report.append("| ").append(order++).append(" | `")
                        .append(result.toolName()).append("` | ")
                        .append(result.isError() ? "失败/未执行" : "已完成")
                        .append(" | ").append(tableCell(toolResultText(result), 240))
                        .append(" |\n");
            }
            String refundText = toolText(request, "refund_order");
            if (refundText.contains("STORE_CREDIT")) {
                report.append("\n- **退款方式**：`STORE_CREDIT`\n");
            } else if (refundText.contains("ORIGINAL_PAYMENT")) {
                report.append("\n- **退款方式**：`ORIGINAL_PAYMENT`\n");
            }
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Renders the real outcome of a single refund approval, denial, or expiry. */
    private static String approvalSingleReport(
            CompletionRequest request, String guidance, boolean expiry) {
        ToolResultMessage result = DemoStructuredPayloads.lastCurrentToolResult(
                request, "refund_order");
        StringBuilder report = new StringBuilder()
                .append("## 退款审批结果\n\n");
        if (result == null) {
            report.append("当前没有收到 `refund_order` 的工具执行结果；退款账本保持 0 次记录。\n");
        } else if (result.isError()) {
            report.append("本次退款**未执行**（审批被拒绝、过期或校验失败），"
                            + "`DemoRefundLedger` 保持 0 次记录。\n\n")
                    .append("### 实际工具结果\n\n```text\nrefund_order: ")
                    .append(fenceSafe(toolResultText(result), 900))
                    .append("\n```\n");
        } else {
            report.append("本次退款已获得批准并**真实执行一次**，结果已写入 `DemoRefundLedger`。\n\n")
                    .append("### 实际工具结果\n\n```text\nrefund_order: ")
                    .append(fenceSafe(toolResultText(result), 900))
                    .append("\n```\n");
        }
        if (expiry) {
            report.append("\n> 审批过期由真实服务端时钟与审批协调器闭合，过期请求不会执行副作用。\n");
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Renders every batch tool result in exact original call order without hiding denials. */
    private static String approvalBatchReport(CompletionRequest request, String guidance) {
        List<ToolResultMessage> results = DemoStructuredPayloads.currentToolResults(request);
        StringBuilder report = new StringBuilder()
                .append("## 批量退款审批结果\n\n")
                .append("以下为框架按原始调用顺序返回的真实工具结果：\n\n")
                .append("| 顺序 | 工具 | 状态 | 实际结果 |\n")
                .append("| --- | --- | --- | --- |\n");
        if (results.isEmpty()) {
            report.append("| - | - | 暂无结果 | 当前请求没有可汇总的工具结果 |\n");
        } else {
            int order = 1;
            for (ToolResultMessage result : results) {
                report.append("| ").append(order++).append(" | `")
                        .append(result.toolName()).append("` | ")
                        .append(result.isError() ? "未执行/错误" : "已执行")
                        .append(" | ").append(tableCell(toolResultText(result), 260))
                        .append(" |\n");
            }
        }
        report.append("\n### 原始工具结果（按调用顺序）\n\n```text\n");
        for (ToolResultMessage result : results) {
            report.append(result.toolName()).append(": ")
                    .append(fenceSafe(toolResultText(result), 700)).append('\n');
        }
        report.append("```\n");
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Summarizes every real materialized attachment with modality, MIME type, name, and size. */
    private static String multimodalReport(CompletionRequest request, String guidance) {
        List<DemoStructuredPayloads.ReceivedAttachment> attachments =
                DemoStructuredPayloads.attachments(request);
        StringBuilder report = new StringBuilder()
                .append("## 多模态附件分析\n\n");
        if (attachments.isEmpty()) {
            report.append("本次请求未包含图片或文档附件。\n");
        } else {
            report.append("模型实际收到 **").append(attachments.size())
                    .append("** 个附件，均已通过框架的真实附件校验与内容传递：\n\n");
            appendAttachmentTable(report, attachments);
            report.append("\n### 逐项说明\n\n");
            int index = 1;
            for (DemoStructuredPayloads.ReceivedAttachment attachment : attachments) {
                report.append("- 附件 #").append(index++).append("：模态 `")
                        .append(attachment.modality().name())
                        .append("`，MIME `").append(attachment.mimeType())
                        .append("`，文件名 `")
                        .append(attachment.fileName() == null
                                ? "(inline image)"
                                : tableCell(attachment.fileName(), 120))
                        .append("`，")
                        .append(attachment.decodedBytes() < 0
                                ? "远端 URL 引用"
                                : "解码后约 `" + attachment.decodedBytes() + "` 字节")
                        .append("。\n");
            }
            report.append("\n所有 `ImageContent` / `DocumentContent` 均保留真实 `mimeType`、"
                    + "`fileName`（文档）与 `modality()`；Provider 未伪造附件类型。\n");
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Renders the asynchronous subtask handle and real polling result. */
    private static String subrunReport(CompletionRequest request, String guidance) {
        ToolResultMessage delegate = DemoStructuredPayloads.lastCurrentToolResult(
                request, "delegate_subtask");
        ToolResultMessage fetched = DemoStructuredPayloads.lastCurrentToolResult(
                request, "get_subtask_result");
        StringBuilder report = new StringBuilder()
                .append("## 子任务协作结果\n\n")
                .append("| 步骤 | 工具 | 状态 |\n")
                .append("| --- | --- | --- |\n")
                .append("| 1 | `delegate_subtask` | ")
                .append(delegate == null
                        ? "未调用"
                        : delegate.isError() ? "调用失败" : "已创建子任务句柄")
                .append(" |\n")
                .append("| 2 | `get_subtask_result` | ")
                .append(fetched == null
                        ? "未读取"
                        : fetched.isError() ? "读取失败" : "已读取真实状态")
                .append(" |\n\n");
        if (delegate != null) {
            report.append("### 子任务句柄\n\n```json\n")
                    .append(fenceSafe(toolResultText(delegate), 1_200))
                    .append("\n```\n\n");
        }
        if (fetched != null) {
            report.append("### 子任务状态与结果\n\n```json\n")
                    .append(fenceSafe(toolResultText(fetched), 1_600))
                    .append("\n```\n");
        }
        if (delegate == null && fetched == null) {
            report.append("当前环境未启用子任务工具或尚未返回结果。\n");
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Renders attachments and real tool results for combined mode without a structured contract. */
    private static String combinedReport(CompletionRequest request, String guidance) {
        List<DemoStructuredPayloads.ReceivedAttachment> attachments =
                DemoStructuredPayloads.attachments(request);
        List<ToolResultMessage> results = DemoStructuredPayloads.currentToolResults(request);
        StringBuilder report = new StringBuilder()
                .append("## 订单退款综合分析\n\n")
                .append("### 1. 订单凭证附件\n\n");
        if (attachments.isEmpty()) {
            report.append("本次请求未包含附件。\n");
        } else {
            appendAttachmentTable(report, attachments);
        }
        report.append("\n### 2. 真实工具结果\n\n");
        if (results.isEmpty()) {
            report.append("暂无工具结果。\n");
        } else {
            int order = 1;
            for (ToolResultMessage result : results) {
                report.append(order++).append(". `").append(result.toolName()).append("`：")
                        .append(result.isError() ? "未执行/错误：" : "成功：")
                        .append(tableCell(toolResultText(result), 300)).append('\n');
            }
        }
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Appends a uniform attachment table shared by multimodal and combined reports. */
    private static void appendAttachmentTable(
            StringBuilder report,
            List<DemoStructuredPayloads.ReceivedAttachment> attachments) {
        report.append("| # | 模态 | MIME 类型 | 文件名 | 解码后大小 |\n")
                .append("| --- | --- | --- | --- | --- |\n");
        int index = 1;
        for (DemoStructuredPayloads.ReceivedAttachment attachment : attachments) {
            report.append("| ").append(index++).append(" | `")
                    .append(attachment.modality().name()).append("` | `")
                    .append(tableCell(attachment.mimeType(), 80)).append("` | `")
                    .append(attachment.fileName() == null
                            ? "(inline image)"
                            : tableCell(attachment.fileName(), 120))
                    .append("` | ")
                    .append(attachment.decodedBytes() < 0
                            ? "remote URL"
                            : attachment.decodedBytes() + " bytes")
                    .append(" |\n");
        }
    }

    /** Returns the visible text of a tool result with an explicit error marker. */
    private static String toolResultText(ToolResultMessage result) {
        String text = textOf(result.content());
        return (result.isError() ? "ERROR: " : "") + (text.isBlank() ? "(empty result)" : text);
    }

    /** Renders an incident report with tables, fenced evidence, and bounded real tool output. */
    private static String incidentReport(CompletionRequest request, String guidance) {
        String time = toolText(request, "system_time");
        String metrics = toolText(request, "server_metrics");
        String skill = toolText(request, "read_skill");
        StringBuilder report = new StringBuilder()
                .append("## 线上服务故障诊断报告\n\n")
                .append("> 本报告由 `demo-sim` 根据本次真实工具结果生成，用于演示完整排查闭环。\n\n")
                .append("### 1. 现场指标\n\n")
                .append("| 检查项 | 工具 | 本次观察 |\n| --- | --- | --- |\n")
                .append("| 服务时间与 JVM 运行时长 | `system_time` | ")
                .append(tableCell(time, 180)).append(" |\n")
                .append("| 堆内存、CPU 与线程 | `server_metrics` | ")
                .append(tableCell(metrics, 220)).append(" |\n")
                .append("| 排查 SOP | `read_skill(incident-triage)` | ")
                .append(tableCell(skill, 160)).append(" |\n\n")
                .append("### 2. 日志分析与根因定位\n\n")
                .append("```text\n")
                .append("system_time: ").append(fenceSafe(time, 500)).append('\n')
                .append("server_metrics: ").append(fenceSafe(metrics, 700)).append('\n')
                .append("skill_loaded: incident-triage\n")
                .append("```\n\n")
                .append("当前证据可以确认现场状态，但**不能仅凭相关性断定根因**。"
                        + "应先定位首个异常时间，再关联请求 ID、线程池、GC 和下游依赖日志；"
                        + "若指标显示资源持续恶化，优先验证队列与锁等待，而不是直接扩容。\n\n")
                .append("### 3. 修复建议\n\n")
                .append("1. **止血**：保留现场并记录版本、告警时间和影响实例；需要重启或扩容时先评估风险。\n")
                .append("2. **定位**：按 `指标 → 首个异常日志 → 依赖调用 → 配置变更` 验证因果，并补一条针对性回归测试。\n")
                .append("3. **验证**：观察错误率、P99 延迟、堆基线和队列深度恢复到基线，再结束处理。\n");
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Renders calculator and knowledge-search results without hiding tool failures. */
    private static String calculationReport(
            CompletionRequest request, String originalPrompt, String guidance) {
        String calculation = toolText(request, "calculate");
        String knowledge = toolText(request, "knowledge_search");
        StringBuilder report = new StringBuilder()
                .append("## 计算与知识汇总\n\n")
                .append("| 项目 | 结果 |\n| --- | --- |\n")
                .append("| 表达式 | `").append(tableCell(extractExpression(originalPrompt), 100)).append("` |\n")
                .append("| `calculate` 返回 | ").append(tableCell(calculation, 260)).append(" |\n")
                .append("| `knowledge_search` 返回 | ").append(tableCell(knowledge, 300)).append(" |\n\n")
                .append("### 核对说明\n\n")
                .append("```text\n")
                .append("expression = ").append(extractExpression(originalPrompt)).append('\n')
                .append("calculate = ").append(fenceSafe(calculation, 500)).append('\n')
                .append("```\n\n")
                .append("计算使用内置递归下降解析器，未启用脚本引擎；知识条目仅作为架构与运维参考，"
                        + "不替代具体业务规则。\n");
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Renders batch outcome and quotes the latest steer/follow-up text when one was supplied. */
    private static String longTaskReport(CompletionRequest request, String guidance) {
        String batch = toolText(request, "batch_diagnostic_job");
        StringBuilder report = new StringBuilder()
                .append("## 长任务执行结果\n\n")
                .append("| 阶段 | 状态 |\n| --- | --- |\n")
                .append("| `batch_diagnostic_job` | ").append(tableCell(batch, 360)).append(" |\n\n")
                .append("任务通过 `ToolUpdateSink` 每 500ms 推送进度，并响应 `CancellationToken`。");
        if (guidance != null) {
            report.append("\n\n### 根据你刚刚的引导调整\n\n> ")
                    .append(quote(guidance))
                    .append("\n\n已将上述内容作为下一轮约束：优先调整批处理的观察粒度、后续步骤和验证方式，"
                            + "而不是忽略引导继续执行原方案。");
        } else {
            report.append("\n\n本轮没有额外引导；如需调整方案，可在运行期间发送 `steer` 或 `follow-up`。");
        }
        report.append("\n\n### 下一步\n\n1. 核对最终进度与耗时。\n2. 对异常分支补充取消和重试验证。\n3. 将可复用步骤沉淀为正式后端任务。\n");
        return report.toString();
    }

    /** Renders a context-aware general answer and explicitly identifies remembered history. */
    private static String generalReport(
            CompletionRequest request, String latestUserText, String guidance) {
        StringBuilder report = new StringBuilder()
                .append("## 回答\n\n")
                .append("你当前的问题是：\n\n> ")
                .append(quote(latestUserText))
                .append("\n\n");
        List<String> previous = previousUserTexts(request, latestUserText);
        if (!previous.isEmpty()) {
            report.append("在本次会话上下文中，我记得你之前提到：\n\n");
            previous.stream().limit(3).forEach(text -> report.append("- ").append(quote(text)).append('\n'));
            report.append('\n');
        }
        report.append("### 建议\n\n")
                .append("1. 先明确期望结果和约束，再拆分可验证的小步骤。\n")
                .append("2. 需要真实数据时调用相应工具，并把事实与推测分开。\n")
                .append("3. 完成后检查结果、异常分支和可回退路径。\n");
        appendGuidance(report, guidance);
        return report.toString();
    }

    /** Appends a bounded, explicit steering section shared by scenario reports. */
    private static void appendGuidance(StringBuilder report, String guidance) {
        if (guidance != null) {
            report.append("\n### 用户引导\n\n> ")
                    .append(quote(guidance))
                    .append("\n\n已在以上方案中引用并响应这条最新引导。\n");
        }
    }

    /** Returns up to three earlier user messages for context-aware general responses. */
    private static List<String> previousUserTexts(CompletionRequest request, String latest) {
        List<String> result = new ArrayList<>();
        for (Message message : request.messages()) {
            if (message instanceof UserMessage user) {
                String text = textOf(user.content());
                if (!text.equals(latest)) {
                    result.add(text);
                }
            }
        }
        int from = Math.max(0, result.size() - 3);
        return List.copyOf(result.subList(from, result.size()));
    }

    /** Returns the last result for a tool, preserving an explicit error marker. */
    private static String toolText(CompletionRequest request, String toolName) {
        for (int index = request.messages().size() - 1; index >= 0; index--) {
            if (request.messages().get(index) instanceof ToolResultMessage result
                    && toolName.equals(result.toolName())) {
                String text = textOf(result.content());
                return (result.isError() ? "ERROR: " : "") + (text.isBlank() ? "(empty result)" : text);
            }
        }
        return "(no result returned)";
    }

    /** Concatenates only visible text blocks; images and opaque signatures are not rendered. */
    private static String textOf(List<ContentBlock> content) {
        StringBuilder text = new StringBuilder();
        content.stream()
                .filter(TextContent.class::isInstance)
                .map(TextContent.class::cast)
                .forEach(block -> text.append(block.text()));
        return text.toString();
    }

    /** Extracts a conservative arithmetic substring from a natural-language calculation prompt. */
    static String extractExpression(String prompt) {
        if (prompt == null) {
            return "1+2*3";
        }
        String bestNumeric = "";
        String bestOperation = "";
        int start = -1;
        for (int index = 0; index <= prompt.length(); index++) {
            char current = index == prompt.length() ? '\0' : prompt.charAt(index);
            boolean allowed = Character.isDigit(current)
                    || Character.isWhitespace(current)
                    || current == '+' || current == '-' || current == '*' || current == '/'
                    || current == '(' || current == ')' || current == '.';
            if (allowed) {
                if (start < 0) {
                    start = index;
                }
                continue;
            }
            if (start >= 0) {
                String candidate = prompt.substring(start, index).trim();
                bestNumeric = betterExpression(candidate, bestNumeric, false);
                bestOperation = betterExpression(candidate, bestOperation, true);
                start = -1;
            }
        }
        return !bestOperation.isEmpty() ? bestOperation : bestNumeric.isEmpty() ? "1+2*3" : bestNumeric;
    }

    /** Chooses the longest useful expression, preferring candidates containing an operator. */
    private static String betterExpression(String candidate, String currentBest, boolean requireOperator) {
        if (candidate.isEmpty() || candidate.chars().noneMatch(Character::isDigit)) {
            return currentBest;
        }
        boolean hasOperator = candidate.chars().anyMatch(character ->
                character == '+' || character == '-' || character == '*' || character == '/');
        if (requireOperator && !hasOperator) {
            return currentBest;
        }
        return candidate.length() > currentBest.length() ? candidate : currentBest;
    }

    /** Makes table cells single-line and bounded without corrupting Unicode. */
    private static String tableCell(String value, int maximum) {
        return clip(value == null ? "" : value.replace('|', '/').replaceAll("\\s+", " "), maximum)
                .replace("`", "'");
    }

    /** Makes fenced evidence bounded and prevents accidental fence termination. */
    private static String fenceSafe(String value, int maximum) {
        return clip(value == null ? "" : value.replace("```", "'''"), maximum);
    }

    /** Quotes user text as a bounded single blockquote line. */
    private static String quote(String value) {
        return clip(value == null ? "" : value.replaceAll("\\s+", " "), 500);
    }

    /** Clips by code point and adds an explicit ellipsis when needed. */
    private static String clip(String value, int maximum) {
        if (value.codePointCount(0, value.length()) <= maximum) {
            return value;
        }
        return value.substring(0, value.offsetByCodePoints(0, maximum)) + "…";
    }
}
