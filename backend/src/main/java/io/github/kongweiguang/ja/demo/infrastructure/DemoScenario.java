/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.infrastructure;

import java.util.Locale;

/**
 * Open-text scenario selection for the credential-free simulated provider.
 *
 * @author kongweiguang
 */
enum DemoScenario {
    INCIDENT,
    CALC,
    LONG,
    GENERAL;

    /** Selects the first matching high-value demo scenario without external services. */
    static DemoScenario detect(String text) {
        String value = text == null ? "" : text.toLowerCase(Locale.ROOT);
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
