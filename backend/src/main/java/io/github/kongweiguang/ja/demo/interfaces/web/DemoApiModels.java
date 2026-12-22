/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/**
 * Frozen REST transport DTOs for Phase 8 with validation and an explicit write-only credential
 * boundary.
 *
 * <p>Existing controller call sites stay compile-compatible through explicit overloaded
 * constructors while the Phase 8 fields are exposed by the canonical record constructors.
 *
 * @author kongweiguang
 */
public final class DemoApiModels {
    /** Prevents instantiation of this DTO holder. */
    private DemoApiModels() {
    }

    /** Active model's truthful multimodal, schema, and attachment-budget capabilities. */
    public record ModelCapabilitiesView(
            boolean tools,
            boolean nativeJsonSchema,
            boolean nativeJsonSchemaWithTools,
            boolean namedToolChoice,
            List<String> inputModalities,
            List<String> allowedMimeTypes,
            long maxFileBytes,
            long maxRequestBytes,
            int maxAttachmentsPerMessage,
            int maxAttachmentsPerRequest) {
    }

    /** Public, redacted configuration response. */
    public record ConfigResponse(
            String mode,
            String provider,
            String api,
            String model,
            String endpoint,
            boolean hasApiKey,
            String apiKeySource,
            String apiKeyMask,
            String thinkingLevel,
            String systemPrompt,
            String toolExecutionMode,
            int maxTurns,
            ModelCapabilitiesView modelCapabilities,
            boolean autoCompactEnabled,
            int contextWindowTokens,
            int outputReserveTokens,
            double autoCompactThreshold,
            int keepRecentTokens,
            int keepRecentTurns,
            String summaryMode,
            boolean observationPruningEnabled,
            boolean overflowRecoveryEnabled) {
        /** Backward-compatible configuration response without model capability or compaction metadata. */
        public ConfigResponse(
                String mode,
                String provider,
                String api,
                String model,
                String endpoint,
                boolean hasApiKey,
                String apiKeySource,
                String apiKeyMask,
                String thinkingLevel,
                String systemPrompt,
                String toolExecutionMode,
                int maxTurns) {
            this(
                    mode, provider, api, model, endpoint, hasApiKey, apiKeySource, apiKeyMask,
                    thinkingLevel, systemPrompt, toolExecutionMode, maxTurns, null,
                    true, 128_000, 8_192, 0.80, 16_384, 2, "auto", true, true);
        }

        /** Backward-compatible configuration response without compaction settings. */
        public ConfigResponse(
                String mode,
                String provider,
                String api,
                String model,
                String endpoint,
                boolean hasApiKey,
                String apiKeySource,
                String apiKeyMask,
                String thinkingLevel,
                String systemPrompt,
                String toolExecutionMode,
                int maxTurns,
                ModelCapabilitiesView modelCapabilities) {
            this(
                    mode, provider, api, model, endpoint, hasApiKey, apiKeySource, apiKeyMask,
                    thinkingLevel, systemPrompt, toolExecutionMode, maxTurns, modelCapabilities,
                    true, 128_000, 8_192, 0.80, 16_384, 2, "auto", true, true);
        }
    }

    /** Partial configuration update; apiKey is write-only at the Jackson boundary. */
    public record ConfigUpdateRequest(
            @Size(max = 16) String mode,
            @Size(max = 64) String provider,
            @Size(max = 64) String api,
            @Size(max = 512) String model,
            @Size(max = 2048) String endpoint,
            @Size(max = 32) String thinkingLevel,
            @Size(max = 20_000) String systemPrompt,
            @Size(max = 32) String toolExecutionMode,
            @Min(1) @Max(100) Integer maxTurns,
            @Size(max = 4_096)
            @JsonProperty(access = JsonProperty.Access.WRITE_ONLY) String apiKey,
            Boolean clearApiKey,
            Boolean autoCompactEnabled,
            @Min(1) Integer contextWindowTokens,
            @Min(0) Integer outputReserveTokens,
            @DecimalMin(value = "0.0", inclusive = false) @DecimalMax("1.0") Double autoCompactThreshold,
            @Min(1) Integer keepRecentTokens,
            @Min(1) Integer keepRecentTurns,
            @Size(max = 32) String summaryMode,
            Boolean observationPruningEnabled,
            Boolean overflowRecoveryEnabled) {
        /** Backward-compatible update omitting compaction settings. */
        public ConfigUpdateRequest(
                String mode,
                String provider,
                String api,
                String model,
                String endpoint,
                String thinkingLevel,
                String systemPrompt,
                String toolExecutionMode,
                Integer maxTurns,
                String apiKey,
                Boolean clearApiKey) {
            this(
                    mode, provider, api, model, endpoint, thinkingLevel, systemPrompt,
                    toolExecutionMode, maxTurns, apiKey, clearApiKey,
                    null, null, null, null, null, null, null, null, null);
        }

        /** Prevents accidental credential or prompt disclosure through diagnostic string conversion. */
        @Override
        public String toString() {
            return "ConfigUpdateRequest(mode=" + mode
                    + ", provider=" + provider
                    + ", api=" + api
                    + ", model=" + model
                    + ", thinkingLevel=" + thinkingLevel
                    + ", toolExecutionMode=" + toolExecutionMode
                    + ", maxTurns=" + maxTurns
                    + ", apiKey=<redacted>"
                    + ", clearApiKey=" + clearApiKey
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

    /** Connection-probe outcome; failures are data so the UI can display them without an exception. */
    public record ConfigTestResponse(
            boolean ok, long latencyMs, String model, String reply, String error) {
    }

    /** Lightweight application health projection. */
    public record HealthResponse(
            String status,
            String javaVersion,
            String store,
            int activeRuns,
            int waitingRuns) {
        /** Backward-compatible projection for callers that do not yet report waiting runs. */
        public HealthResponse(String status, String javaVersion, String store, int activeRuns) {
            this(status, javaVersion, store, activeRuns, 0);
        }
    }

    /** Tool, Skill, MCP, output-contract, and active model capability directory. */
    public record CapabilitiesResponse(
            List<ToolCapability> tools,
            List<SkillCapability> skills,
            List<McpCapability> mcpServers,
            List<OutputContractView> outputContracts,
            ModelCapabilitiesView modelCapabilities) {
        /** Backward-compatible directory without the output-contract or model-capability sections. */
        public CapabilitiesResponse(
                List<ToolCapability> tools,
                List<SkillCapability> skills,
                List<McpCapability> mcpServers) {
            this(tools, skills, mcpServers, List.of(), null);
        }

        /** Backward-compatible directory without the active model-capability section. */
        public CapabilitiesResponse(
                List<ToolCapability> tools,
                List<SkillCapability> skills,
                List<McpCapability> mcpServers,
                List<OutputContractView> outputContracts) {
            this(tools, skills, mcpServers, outputContracts, null);
        }
    }

    /** Safe tool metadata and its generated JSON Schema. */
    public record ToolCapability(
            String name,
            String description,
            boolean readOnly,
            boolean concurrencySafe,
            boolean requiresApproval,
            Object inputSchema) {
    }

    /** Skill directory entry without its lazily loaded body. */
    public record SkillCapability(
            String name, String description, String sourceId, List<String> tags) {
    }

    /** Optional MCP health snapshot. */
    public record McpCapability(
            String serverId,
            String endpoint,
            boolean available,
            int toolCount,
            String errorMessage) {
    }

    /** Complete lazily loaded skill document. */
    public record SkillDetailResponse(
            String name, String description, List<String> tags, String body) {
    }

    /** Optional session creation body. */
    public record CreateSessionRequest(@Size(max = 255) String title) {
    }

    /** Session rename body. */
    public record RenameSessionRequest(@NotBlank @Size(max = 255) String title) {
    }

    /** Session list item including running and approval state for reconnect recovery. */
    public record SessionSummary(
            String sessionId,
            String title,
            long version,
            String tipEntryId,
            int messageCount,
            String activeRunId,
            String suspendedRunId,
            String runState,
            int pendingApprovalCount,
            Instant createdAt,
            Instant updatedAt) {
        /** Backward-compatible summary without Phase 8 run and approval projections. */
        public SessionSummary(
                String sessionId,
                String title,
                long version,
                String tipEntryId,
                int messageCount,
                String activeRunId,
                Instant createdAt,
                Instant updatedAt) {
            this(sessionId, title, version, tipEntryId, messageCount, activeRunId,
                    null, null, 0, createdAt, updatedAt);
        }
    }

    /** Active-path session detail with pending approval batch and child-run projections. */
    public record SessionDetail(
            String sessionId,
            String title,
            long version,
            String tipEntryId,
            String activeRunId,
            String suspendedRunId,
            String runState,
            ApprovalBatchView pendingApproval,
            List<MessageView> messages,
            List<ChildRunView> children,
            String streamEpoch,
            String activeOperationKey,
            String eligibleParentRunId,
            boolean hasRuns) {
        /** Backward-compatible detail without recovery epochs and operation identity. */
        public SessionDetail(
                String sessionId,
                String title,
                long version,
                String tipEntryId,
                String activeRunId,
                String suspendedRunId,
                String runState,
                ApprovalBatchView pendingApproval,
                List<MessageView> messages,
                List<ChildRunView> children) {
            this(sessionId, title, version, tipEntryId, activeRunId, suspendedRunId, runState,
                    pendingApproval, messages, children, null, null, null, false);
        }

        /** Backward-compatible detail without Phase 8 approval and child-run fields. */
        public SessionDetail(
                String sessionId,
                String title,
                long version,
                String tipEntryId,
                String activeRunId,
                List<MessageView> messages) {
            this(sessionId, title, version, tipEntryId, activeRunId,
                    null, null, null, messages, List.of(), null, null, null, false);
        }

        /** Backward-compatible detail with epoch and operation key but no eligible parent. */
        public SessionDetail(
                String sessionId,
                String title,
                long version,
                String tipEntryId,
                String activeRunId,
                String suspendedRunId,
                String runState,
                ApprovalBatchView pendingApproval,
                List<MessageView> messages,
                List<ChildRunView> children,
                String streamEpoch,
                String activeOperationKey) {
            this(sessionId, title, version, tipEntryId, activeRunId, suspendedRunId, runState,
                    pendingApproval, messages, children, streamEpoch, activeOperationKey, null, false);
        }

        /** Backward-compatible detail with eligible parent but without hasRuns. */
        public SessionDetail(
                String sessionId,
                String title,
                long version,
                String tipEntryId,
                String activeRunId,
                String suspendedRunId,
                String runState,
                ApprovalBatchView pendingApproval,
                List<MessageView> messages,
                List<ChildRunView> children,
                String streamEpoch,
                String activeOperationKey,
                String eligibleParentRunId) {
            this(sessionId, title, version, tipEntryId, activeRunId, suspendedRunId, runState,
                    pendingApproval, messages, children, streamEpoch, activeOperationKey,
                    eligibleParentRunId, false);
        }
    }

    /** Durable operation-key resolution used to verify ambiguous submission recovery. */
    public record OperationLookupResponse(
            String operationKey,
            String runId,
            String state,
            String streamEpoch) {
    }

    /** Frontend-friendly message projection, including tool, attachment, structured, and compaction variants. */
    public record MessageView(
            String entryId,
            String parentId,
            String type,
            String role,
            String text,
            String thinking,
            List<ToolCallView> toolCalls,
            List<AttachmentMetaView> attachments,
            String toolCallId,
            String toolName,
            boolean isError,
            long durationMillis,
            CompactionView compaction,
            StructuredOutputView structuredOutput,
            Instant createdAt) {
        /** Backward-compatible projection without Phase 8 attachment and structured-output fields. */
        public MessageView(
                String entryId,
                String parentId,
                String type,
                String role,
                String text,
                String thinking,
                List<ToolCallView> toolCalls,
                String toolCallId,
                String toolName,
                boolean isError,
                long durationMillis,
                CompactionView compaction,
                Instant createdAt) {
            this(entryId, parentId, type, role, text, thinking, toolCalls, List.of(),
                    toolCallId, toolName, isError, durationMillis, compaction, null, createdAt);
        }
    }

    /** Safe tool-call arguments projected from domain JSON. */
    public record ToolCallView(String id, String name, Object arguments) {
    }

    /** Append-only compaction boundary with optional extended telemetry metadata. */
    public record CompactionView(
            String summary,
            String firstKeptEntryId,
            long tokensBefore,
            long tokensAfter,
            String trigger,
            String strategy,
            Boolean splitTurn,
            Integer removedMessages,
            Integer retainedMessages,
            Long durationMillis,
            String customInstructions) {
        /** Backward-compatible compaction boundary without extended metadata. */
        public CompactionView(
                String summary, String firstKeptEntryId, long tokensBefore, long tokensAfter) {
            this(summary, firstKeptEntryId, tokensBefore, tokensAfter,
                    null, null, null, null, null, null, null);
        }
    }

    /** Complete session tree, including inactive branches. */
    public record TreeResponse(String sessionId, String tipEntryId, List<TreeNode> nodes) {
    }

    /** One tree node and its active-path marker. */
    public record TreeNode(
            String id,
            String parentId,
            long revision,
            String type,
            String role,
            String preview,
            boolean onActivePath,
            Instant createdAt) {
    }

    /** Branch tip switch request. */
    public record BranchRequest(@NotBlank @Size(max = 128) String targetEntryId) {
    }

    /** Prompt, optional idempotency key, and optional structured-output selection for a run. */
    public record RunRequest(
            @Size(max = 20_000) String text,
            @Size(max = 256) String operationKey,
            @Size(max = 128) String outputContractId,
            @Size(max = 32) String outputStrategy) {
        /** Backward-compatible request without structured-output selection. */
        public RunRequest(String text, String operationKey) {
            this(text, operationKey, null, null);
        }

        /** Reports whether the request carries non-blank prompt text (attachments may be the only input). */
        public boolean hasText() {
            return text != null && !text.isBlank();
        }
    }

    /** Accepted asynchronous run handle. */
    public record RunAccepted(
            String runId,
            String sessionId,
            String state,
            String streamEpoch) {
        /** Backward-compatible handle for callers that do not yet report a stream epoch. */
        public RunAccepted(String runId, String sessionId, String state) {
            this(runId, sessionId, state, null);
        }
    }

    /** Steering or follow-up text. */
    public record TextRequest(@NotBlank @Size(max = 20_000) String text) {
    }

    /** Queue acceptance response. */
    public record QueueResponse(boolean queued, String mode) {
    }

    /** Optional abort reason. */
    public record AbortRequest(@Size(max = 500) String reason) {
    }

    /** Cooperative abort acceptance response. */
    public record AbortResponse(boolean aborted) {
    }

    /** Optional manual compaction request body supporting custom focus instructions and idempotency. */
    public record CompactRequest(
            @Size(max = 2_000) String customInstructions,
            @Size(max = 256) String operationKey) {
    }

    /** Manual compaction outcome with skip reason and telemetry diagnostics. */
    public record CompactResponse(
            boolean compacted,
            String summary,
            long tokensBefore,
            long tokensAfter,
            String entryId,
            String firstKeptEntryId,
            String reason,
            String skipReason,
            String trigger,
            String strategy,
            Boolean splitTurn,
            Integer removedMessages,
            Integer retainedMessages,
            Long savedTokens,
            Long durationMillis) {
        /** Backward-compatible manual compaction outcome without extended diagnostics. */
        public CompactResponse(
                boolean compacted, String summary, long tokensBefore, long tokensAfter) {
            this(compacted, summary, tokensBefore, tokensAfter,
                    null, null, compacted ? "APPLIED" : null, null, null, null, null, null, null, null, null);
        }
    }

    /** Current context-window token accounting and boundary counts for one session. */
    public record SessionContextView(
            long systemTokens,
            long toolSchemaTokens,
            long responseSchemaTokens,
            long conversationTokens,
            long toolObservationTokens,
            long attachmentTokens,
            long effectiveInputTokens,
            long inputLimitTokens,
            long triggerTokens,
            long targetTokens,
            long contextWindowTokens,
            long outputReserveTokens,
            double utilizationRatio,
            String estimateSource,
            String latestCompactionEntryId,
            long compactionCount,
            boolean autoCompactEnabled,
            String summaryMode,
            int activeMessageCount,
            int compactedMessageCount) {
    }

    /** Authorized attachment metadata with a same-origin preview URL. */
    public record AttachmentMetaView(
            String attachmentId,
            String modality,
            String mimeType,
            String fileName,
            long sizeBytes,
            String previewUrl) {
    }

    /** Frozen approval batch exposed to the approval panel and SSE consumers. */
    public record ApprovalBatchView(
            String batchId,
            String runId,
            long batchVersion,
            long expectedSessionVersion,
            Instant serverTime,
            List<ApprovalItemView> approvals,
            String state) {
        /** Backward-compatible batch projection; callers should supply durable state explicitly. */
        public ApprovalBatchView(
                String batchId,
                String runId,
                long batchVersion,
                long expectedSessionVersion,
                Instant serverTime,
                List<ApprovalItemView> approvals) {
            this(batchId, runId, batchVersion, expectedSessionVersion, serverTime, approvals, null);
        }
    }

    /** One frozen tool approval request with its safe projected argument summary. */
    public record ApprovalItemView(
            String approvalId,
            String batchId,
            String toolCallId,
            String toolName,
            String reason,
            Map<String, Object> argumentSummary,
            String status,
            Instant createdAt,
            Instant expiresAt,
            ApprovalResolutionView resolution) {
    }

    /** Recorded approval outcome and authenticated decision owner. */
    public record ApprovalResolutionView(
            String approvalId,
            String decision,
            String decidedBy,
            String reason,
            Instant decidedAt) {
    }

    /** Reconnect-safe approval status snapshot for one session. */
    public record ApprovalStatusResponse(boolean hasPending, ApprovalBatchView batch) {
    }

    /** Single-tool approval decision with optimistic session version guard. */
    public record ApprovalDecisionRequest(
            @Min(0) long expectedSessionVersion,
            @NotBlank @Pattern(regexp = "APPROVE|DENY") String decision,
            @Size(max = 500) String reason) {
    }

    /** Approval decision acceptance with refreshed batch and run continuation metadata. */
    public record ApprovalDecisionResponse(
            String runId,
            String batchId,
            String state,
            long batchVersion,
            int remaining,
            boolean resumed,
            String streamEpoch,
            ApprovalBatchView batch) {
    }

    /** Built-in structured-output contract descriptor and generated JSON Schema. */
    public record OutputContractView(
            String id,
            String name,
            String description,
            String strategy,
            int maxCorrectionAttempts,
            Map<String, Object> schema) {
    }

    /** Validated structured-output projection for one run. */
    public record StructuredOutputView(
            String runId,
            String finalEntryId,
            String contractId,
            String contractName,
            String strategyUsed,
            int correctionAttempts,
            boolean valid,
            Map<String, Object> value,
            Map<String, Object> schema,
            String rawJson) {
    }

    /** Explicit child-run delegation request scoped to a parent session and run. */
    public record SpawnChildRequest(
            @NotBlank @Size(max = 128) String sessionId,
            @NotBlank @Size(max = 20_000) String task,
            @Size(max = 2_000) String backgroundSummary,
            Boolean inheritContext) {
    }

    /** Child-run projection for collaboration cards and reconnect recovery. */
    public record ChildRunView(
            String childSessionId,
            String childRunId,
            String parentSessionId,
            String parentRunId,
            String title,
            String state,
            int turns,
            String summary,
            String errorMessage,
            long durationMillis,
            Instant createdAt) {
    }

    /** Aggregated Micrometer-backed observability snapshot for the Inspector metrics panel. */
    public record ObservabilitySummary(
            boolean available,
            Instant capturedAt,
            long activeRuns,
            long waitingRuns,
            long completedRuns,
            long failedRuns,
            long cancelledRuns,
            long modelCalls,
            double modelAvgLatencyMs,
            double modelP95LatencyMs,
            TokenMetricsView tokens,
            ToolMetricsView tools,
            ApprovalMetricsView approvals,
            long outputCorrections,
            SubRunMetricsView subRuns,
            List<Long> recentLatenciesMs,
            long compactionsTotal,
            long compactionTokensSaved) {
        /** Backward-compatible summary omitting compaction counters. */
        public ObservabilitySummary(
                boolean available,
                Instant capturedAt,
                long activeRuns,
                long waitingRuns,
                long completedRuns,
                long failedRuns,
                long cancelledRuns,
                long modelCalls,
                double modelAvgLatencyMs,
                double modelP95LatencyMs,
                TokenMetricsView tokens,
                ToolMetricsView tools,
                ApprovalMetricsView approvals,
                long outputCorrections,
                SubRunMetricsView subRuns,
                List<Long> recentLatenciesMs) {
            this(
                    available, capturedAt, activeRuns, waitingRuns, completedRuns, failedRuns,
                    cancelledRuns, modelCalls, modelAvgLatencyMs, modelP95LatencyMs, tokens, tools,
                    approvals, outputCorrections, subRuns, recentLatenciesMs, 0L, 0L);
        }
    }

    /** Token accounting counters grouped by usage kind. */
    public record TokenMetricsView(
            long input,
            long output,
            long cacheRead,
            long cacheWrite,
            long reasoning,
            long total) {
    }

    /** Tool execution outcome counters. */
    public record ToolMetricsView(long success, long error, long denied) {
    }

    /** Approval lifecycle counters and aggregate wait time. */
    public record ApprovalMetricsView(
            long requested,
            long approved,
            long denied,
            long expired,
            double avgWaitMs) {
    }

    /** Delegated sub-run outcome counters. */
    public record SubRunMetricsView(long total, long completed, long failed, long cancelled) {
    }
}
