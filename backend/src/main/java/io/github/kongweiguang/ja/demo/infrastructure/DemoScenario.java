/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import java.util.Locale;

/**
 * Open-text scenario selection for the credential-free simulated provider.
 *
 * @author kongweiguang
 */
enum DemoScenario {
    ORDER_REFUND_FLAGSHIP,
    INCIDENT,
    CALC,
    LONG,
    GENERAL,
    APPROVAL_SINGLE,
    APPROVAL_BATCH,
    APPROVAL_EXPIRY,
    STRUCTURED_RETRY,
    MULTIMODAL,
    SUBRUN,
    COMBINED,
    EXTERNAL_TOOL,
    LARGE_OUTPUT,
    PAUSE_DEMO,
    GUARDRAIL_DEMO,
    TOOL_SEARCH_DEMO;

    /** Selects the first matching high-value demo scenario without external services. */
    static DemoScenario detect(String text) {
        String value = text == null ? "" : text.toLowerCase(Locale.ROOT);
        if (containsAny(value, "浏览器上下文", "客户端工具", "external tool", "browser_capture_context")) {
            return EXTERNAL_TOOL;
        }
        if (containsAny(value, "大日志", "大输出", "offload", "large report", "generate_large_report")) {
            return LARGE_OUTPUT;
        }
        if (containsAny(value, "暂停演示", "pause demo", "可暂停")) {
            return PAUSE_DEMO;
        }
        if (containsAny(value, "脱敏", "pii", "手机号", "身份证", "guardrail demo")) {
            return GUARDRAIL_DEMO;
        }
        if (containsAny(value,
                "tool_search", "延迟工具", "发票", "invoice", "查发票", "账单发票", "lookup_invoice",
                "inspect_service_health", "服务健康巡检", "服务健康", "query_support_ticket", "客户工单",
                "get_sla_policy", "sla 政策", "sla政策")) {
            return TOOL_SEARCH_DEMO;
        }
        if (containsAny(value, "批量处理", "两笔退款", "批量退款", "batch refund")) {
            return APPROVAL_BATCH;
        }
        if (containsAny(value, "审批过期", "过期审批", "approval expiry", "approval expire",
                "expire approval")) {
            return APPROVAL_EXPIRY;
        }
        if (containsAny(value, "退款审批", "refund approval", "演示一笔退款", "单笔退款")) {
            return APPROVAL_SINGLE;
        }
        if (containsAny(value, "订单退款分析", "refund analysis", "退款流程", "演练", "outcome_unknown")) {
            return ORDER_REFUND_FLAGSHIP;
        }
        if (containsAny(value, "委派", "子任务", "delegate", "subtask")) {
            return SUBRUN;
        }
        if (containsAny(value, "订单凭证", "combined")
                || (value.contains("订单") && containsAny(value, "附件", "凭证", "上传"))) {
            return COMBINED;
        }
        if (containsAny(value, "生成事件分析报告", "事件分析报告", "结构化", "structured",
                "incident report", "code review", "代码审查")) {
            return STRUCTURED_RETRY;
        }
        if (containsAny(value, "图片", "pdf", "附件", "上传", "multimodal", "image")) {
            return MULTIMODAL;
        }
        if (containsAny(value, "排查", "故障", "监控", "指标", "metrics", "incident")) {
            return INCIDENT;
        }
        if (containsAny(value, "长任务", "批处理", "诊断任务", "batch_diagnostic_job",
                "diagnostic", "steer", "慢", "演示打断", "slow")) {
            return LONG;
        }
        if (containsAny(value, "计算", "预算", "表达式", "calc", "算")) {
            return CALC;
        }
        if (containsAny(value, "订单", "退款", "order", "refund")) {
            return ORDER_REFUND_FLAGSHIP;
        }
        return GENERAL;
    }

    /** Returns whether any keyword occurs in the normalized input. */
    private static boolean containsAny(String value, String... keywords) {
        for (String keyword : keywords) {
            if (value.contains(keyword.toLowerCase(Locale.ROOT))) {
                return true;
            }
        }
        return false;
    }
}
