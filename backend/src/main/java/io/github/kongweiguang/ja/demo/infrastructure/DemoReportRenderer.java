/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import io.github.kongweiguang.ja.ai.domain.model.CompletionRequest;
import io.github.kongweiguang.ja.ai.domain.model.ContentBlock;
import io.github.kongweiguang.ja.ai.domain.model.Message;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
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
            case INCIDENT -> incidentReport(request, guidance);
            case CALC -> calculationReport(request, originalPrompt, guidance);
            case LONG -> longTaskReport(request, guidance);
            case GENERAL -> generalReport(request, latestUserText, guidance);
        };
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
        String calculation = toolText(request, "calculator");
        String knowledge = toolText(request, "knowledge_search");
        StringBuilder report = new StringBuilder()
                .append("## 计算与知识汇总\n\n")
                .append("| 项目 | 结果 |\n| --- | --- |\n")
                .append("| 表达式 | `").append(tableCell(extractExpression(originalPrompt), 100)).append("` |\n")
                .append("| `calculator` 返回 | ").append(tableCell(calculation, 260)).append(" |\n")
                .append("| `knowledge_search` 返回 | ").append(tableCell(knowledge, 300)).append(" |\n\n")
                .append("### 核对说明\n\n")
                .append("```text\n")
                .append("expression = ").append(extractExpression(originalPrompt)).append('\n')
                .append("calculator = ").append(fenceSafe(calculation, 500)).append('\n')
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
