/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.domain.output;

import io.github.kongweiguang.ja.agent.application.OutputContracts;
import io.github.kongweiguang.ja.agent.domain.output.OutputContract;
import java.util.List;
import java.util.Objects;
import java.util.Optional;

/**
 * Registry of built-in Ja 1.0 structured-output contracts backed by immutable Java records.
 *
 * <p>Each registration pairs a framework {@link OutputContract} (strict schema and bounded
 * correction policy) with presentation metadata so clients can select templates without coupling to
 * internal runtime configuration.
 *
 * @author kongweiguang
 */
public final class DemoOutputContracts {
    /** Stable identity of the incident-report contract. */
    public static final String INCIDENT_REPORT_ID = "incident-report";
    /** Stable identity of the code-review contract. */
    public static final String CODE_REVIEW_ID = "code-review";
    /** Stable identity of the flagship order-analysis contract. */
    public static final String ORDER_ANALYSIS_ID = "order-analysis";

    /**
     * Display metadata bound to one framework output contract.
     *
     * @author kongweiguang
     * @param id stable contract identity
     * @param name human-readable template name
     * @param description short template description
     * @param contract framework contract carrying schema and correction policy
     */
    public record Registration(
            String id,
            String name,
            String description,
            OutputContract<?> contract) {
        /** Rejects incomplete registrations so lookups always yield complete metadata. */
        public Registration {
            if (id == null || id.isBlank()) {
                throw new IllegalArgumentException("output contract registration id is required");
            }
            if (name == null || name.isBlank()) {
                throw new IllegalArgumentException("output contract registration name is required");
            }
            if (description == null || description.isBlank()) {
                throw new IllegalArgumentException("output contract registration description is required");
            }
            Objects.requireNonNull(contract, "contract");
        }
    }

    /** Built-in incident-report template. */
    public static final Registration INCIDENT_REPORT = new Registration(
            INCIDENT_REPORT_ID,
            "事件分析报告",
            "汇总事件严重程度、关键发现与处理建议的结构化报告。",
            OutputContracts.forRecord(INCIDENT_REPORT_ID, IncidentReport.class));

    /** Built-in code-review template. */
    public static final Registration CODE_REVIEW = new Registration(
            CODE_REVIEW_ID,
            "代码审查报告",
            "汇总问题清单、改进建议与审查结论的结构化报告。",
            OutputContracts.forRecord(CODE_REVIEW_ID, CodeReviewReport.class));

    /** Built-in order-analysis template. */
    public static final Registration ORDER_ANALYSIS = new Registration(
            ORDER_ANALYSIS_ID,
            "订单异常分析",
            "汇总订单标识、状态、金额与风险点的结构化分析结果。",
            OutputContracts.forRecord(ORDER_ANALYSIS_ID, OrderAnalysis.class));

    private static final List<Registration> ALL = List.of(
            ORDER_ANALYSIS, INCIDENT_REPORT, CODE_REVIEW);

    /** Prevents instantiation of this registry holder. */
    private DemoOutputContracts() {
    }

    /** Returns all built-in registrations in stable presentation order. */
    public static List<Registration> all() {
        return ALL;
    }

    /** Looks up one built-in registration by its stable contract identity. */
    public static Optional<Registration> find(String id) {
        if (id == null || id.isBlank()) {
            return Optional.empty();
        }
        return ALL.stream().filter(item -> item.id().equals(id)).findFirst();
    }
}
