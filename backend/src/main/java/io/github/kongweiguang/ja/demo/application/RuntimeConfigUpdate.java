/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import com.fasterxml.jackson.annotation.JsonIgnore;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;

/**
 * Partial configuration change accepted by the application service.
 *
 * @param apiKey write-only credential material; never include it in logs or responses
 * @author kongweiguang
 */
public record RuntimeConfigUpdate(
        String mode,
        String provider,
        String api,
        String model,
        String endpoint,
        ThinkingLevel thinkingLevel,
        String systemPrompt,
        ToolExecutionMode toolExecutionMode,
        Integer maxTurns,
        @JsonIgnore String apiKey,
        Boolean clearApiKey,
        String authenticationMode,
        Boolean autoCompactEnabled,
        Integer contextWindowTokens,
        Integer outputReserveTokens,
        Double autoCompactThreshold,
        Integer keepRecentTokens,
        Integer keepRecentTurns,
        String summaryMode,
        Boolean observationPruningEnabled,
        Boolean overflowRecoveryEnabled) {
    /** Backward-compatible partial update leaving authenticationMode and compaction settings unchanged. */
    public RuntimeConfigUpdate(
            String mode,
            String provider,
            String api,
            String model,
            String endpoint,
            ThinkingLevel thinkingLevel,
            String systemPrompt,
            ToolExecutionMode toolExecutionMode,
            Integer maxTurns,
            String apiKey,
            Boolean clearApiKey) {
        this(
                mode,
                provider,
                api,
                model,
                endpoint,
                thinkingLevel,
                systemPrompt,
                toolExecutionMode,
                maxTurns,
                apiKey,
                clearApiKey,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null);
    }

    /** Backward-compatible partial update leaving authenticationMode unchanged. */
    public RuntimeConfigUpdate(
            String mode,
            String provider,
            String api,
            String model,
            String endpoint,
            ThinkingLevel thinkingLevel,
            String systemPrompt,
            ToolExecutionMode toolExecutionMode,
            Integer maxTurns,
            String apiKey,
            Boolean clearApiKey,
            Boolean autoCompactEnabled,
            Integer contextWindowTokens,
            Integer outputReserveTokens,
            Double autoCompactThreshold,
            Integer keepRecentTokens,
            Integer keepRecentTurns,
            String summaryMode,
            Boolean observationPruningEnabled,
            Boolean overflowRecoveryEnabled) {
        this(
                mode,
                provider,
                api,
                model,
                endpoint,
                thinkingLevel,
                systemPrompt,
                toolExecutionMode,
                maxTurns,
                apiKey,
                clearApiKey,
                null,
                autoCompactEnabled,
                contextWindowTokens,
                outputReserveTokens,
                autoCompactThreshold,
                keepRecentTokens,
                keepRecentTurns,
                summaryMode,
                observationPruningEnabled,
                overflowRecoveryEnabled);
    }

    /** Prevents accidental credential disclosure through diagnostic string conversion. */
    @Override
    public String toString() {
        return "RuntimeConfigUpdate(mode=" + mode
                + ", provider=" + provider
                + ", api=" + api
                + ", model=" + model
                + ", thinkingLevel=" + thinkingLevel
                + ", toolExecutionMode=" + toolExecutionMode
                + ", maxTurns=" + maxTurns
                + ", apiKey=<redacted>"
                + ", clearApiKey=" + clearApiKey
                + ", authenticationMode=" + authenticationMode
                + ", autoCompactEnabled=" + autoCompactEnabled
                + ", contextWindowTokens=" + contextWindowTokens
                + ", outputReserveTokens=" + outputReserveTokens
                + ", autoCompactThreshold=" + autoCompactThreshold
                + ", keepRecentTokens=" + keepRecentTokens
                + ", keepRecentTurns=" + keepRecentTurns
                + ", summaryMode=" + summaryMode
                + ", observationPruningEnabled=" + observationPruningEnabled
                + ", overflowRecoveryEnabled=" + overflowRecoveryEnabled
                + ")";
    }
}
