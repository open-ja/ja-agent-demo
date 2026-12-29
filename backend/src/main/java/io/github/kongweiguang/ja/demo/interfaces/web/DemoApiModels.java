/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/**
 * Clean-slate Ja 1.0 {@code /api/v1} REST transport DTOs matching the frozen Studio contract
 * field-for-field with zero legacy compatibility shims.
 *
 * @author kongweiguang
 */
public final class DemoApiModels {
    /** Prevents instantiation of this DTO holder. */
    private DemoApiModels() {
    }

    /** Profile budget ceiling summary exposed on {@code GET /api/v1/profiles}. */
    public record BudgetSummaryView(
            Integer maxModelCalls,
            Integer maxToolCalls,
            Long maxTotalTokens,
            Long maxWallTimeSeconds,
            String maxCostAmount,
            String maxCostCurrency) {
    }

    /** Registered profile descriptor returned by {@code GET /api/v1/profiles}. */
    public record ProfileSummaryView(
            String id,
            String displayName,
            String description,
            String defaultModel,
            List<String> candidateModels,
            List<String> allowedTools,
            List<String> mcpServerIds,
            String defaultOutputContractId,
            String thinkingLevel,
            BudgetSummaryView budgetSummary) {
    }

    /** Active model capability descriptor. */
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

    /** Public, redacted runtime configuration snapshot. */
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
            String authenticationMode,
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
    }

    /** Partial configuration update; {@code apiKey} is strictly write-only at Jackson boundaries. */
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
            @Size(max = 32) String authenticationMode,
            Boolean autoCompactEnabled,
            @Min(1) Integer contextWindowTokens,
            @Min(0) Integer outputReserveTokens,
            @DecimalMin(value = "0.0", inclusive = false) @DecimalMax("1.0") Double autoCompactThreshold,
            @Min(1) Integer keepRecentTokens,
            @Min(1) Integer keepRecentTurns,
            @Size(max = 32) String summaryMode,
            Boolean observationPruningEnabled,
            Boolean overflowRecoveryEnabled) {
        /** Prevents credential or prompt leakage via {@code toString()}. */
        @Override
        public String toString() {
            return "ConfigUpdateRequest(mode=" + mode
                    + ", provider=" + provider
                    + ", api=" + api
                    + ", model=" + model
                    + ", authenticationMode=" + authenticationMode
                    + ", apiKey=<redacted>)";
        }
    }

    /** Side-effect-free route preview and validation response. */
    public record ConfigValidateResponse(
            boolean valid,
            String resolvedEndpoint,
            String normalizedOrigin,
            String authenticationMode,
            String error) {
    }

    /** Connection-probe outcome. */
    public record ConfigTestResponse(
            boolean ok, long latencyMs, String model, String reply, String error) {
    }

    /** Lightweight application health projection. */
    public record HealthResponse(
            String status,
            String javaVersion,
            String store,
            int activeRuns,
            int waitingRuns,
            int unknownOutcomeRuns) {
    }

    /** Tool, skill, MCP, output-contract, and active model capability directory. */
    public record CapabilitiesResponse(
            List<ToolCapability> tools,
            List<SkillCapability> skills,
            List<McpCapabilityView> mcpServers,
            List<OutputContractView> outputContracts,
            ModelCapabilitiesView modelCapabilities) {
    }

    /** Safe tool metadata and generated JSON Schema. */
    public record ToolCapability(
            String name,
            String description,
            boolean readOnly,
            boolean concurrencySafe,
            boolean requiresApproval,
            Object inputSchema) {
    }

    /** Skill directory entry without lazily loaded body. */
    public record SkillCapability(
            String name, String description, String sourceId, List<String> tags) {
    }

    /** MCP server health snapshot with catalog version marker. */
    public record McpCapabilityView(
            String serverId,
            String endpoint,
            boolean available,
            int toolCount,
            long version,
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

    /** Session list summary with authoritative run state. */
    public record SessionSummary(
            String sessionId,
            String title,
            long version,
            String tipEntryId,
            int messageCount,
            String activeRunId,
            String suspendedRunId,
            String runState,
            int pendingSuspensionCount,
            Instant createdAt,
            Instant updatedAt) {
    }

    /** Active-path session detail with unified suspension, child, and delegation projections. */
    public record SessionDetail(
            String sessionId,
            String title,
            long version,
            String tipEntryId,
            String activeRunId,
            String suspendedRunId,
            String runState,
            SuspensionBatchView suspension,
            List<MessageView> messages,
            List<ChildRunView> children,
            String streamEpoch,
            String latestRunId,
            String eligibleParentRunId,
            boolean hasRuns,
            String defaultChildProfileId,
            String childDelegationDisabledReason) {
        /** Backward-compatible constructor omitting delegation metadata fields. */
        public SessionDetail(
                String sessionId,
                String title,
                long version,
                String tipEntryId,
                String activeRunId,
                String suspendedRunId,
                String runState,
                SuspensionBatchView suspension,
                List<MessageView> messages,
                List<ChildRunView> children,
                String streamEpoch,
                String latestRunId,
                String eligibleParentRunId,
                boolean hasRuns) {
            this(
                    sessionId,
                    title,
                    version,
                    tipEntryId,
                    activeRunId,
                    suspendedRunId,
                    runState,
                    suspension,
                    messages,
                    children,
                    streamEpoch,
                    latestRunId,
                    eligibleParentRunId,
                    hasRuns,
                    null,
                    null);
        }
    }

    /** Durable operation-key lookup response. */
    public record OperationLookupResponse(
            String operationKey,
            String runId,
            String state,
            String streamEpoch) {
    }

    /** Frontend-friendly message projection. */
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
    }

    /** Safe tool-call arguments projected from domain JSON. */
    public record ToolCallView(String id, String name, Object arguments) {
    }

    /** Append-only compaction boundary projection. */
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
    }

    /** Complete session tree including inactive branches. */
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

    /** Request body for {@code POST /api/v1/sessions/{sid}/runs}. */
    public record StartRunRequest(
            @Size(max = 20_000) String text,
            @Size(max = 128) String profileId,
            @Size(max = 128) String outputContractId,
            @Size(max = 256) String operationKey,
            @Size(max = 32) String mode,
            Double temperature,
            @Min(1) Integer maxTokens,
            @Size(max = 32) String thinkingLevel,
            Boolean drillOutcomeUnknown,
            @Size(max = 32) String outputMode,
            @Size(max = 32) String outputStrategy) {
        /** Backward-compatible constructor defaulting outputMode and outputStrategy to null. */
        public StartRunRequest(
                String text,
                String profileId,
                String outputContractId,
                String operationKey,
                String mode,
                Double temperature,
                Integer maxTokens,
                String thinkingLevel,
                Boolean drillOutcomeUnknown) {
            this(
                    text,
                    profileId,
                    outputContractId,
                    operationKey,
                    mode,
                    temperature,
                    maxTokens,
                    thinkingLevel,
                    drillOutcomeUnknown,
                    null,
                    null);
        }

        /** Returns whether non-blank prompt text is present. */
        public boolean hasText() {
            return text != null && !text.isBlank();
        }
    }

    /** HTTP {@code 202 Accepted} response returned when a run is started or enqueued. */
    public record RunAcceptedResponse(
            String sessionId,
            String runId,
            String state,
            String streamEpoch,
            long cursor,
            String operationKey,
            String profileId) {
    }

    /** Unified run control command ({@code STEER}, {@code FOLLOW_UP}, or {@code CANCEL}). */
    public record RunCommandRequest(
            @NotBlank @Size(max = 32) String type,
            @Size(max = 20_000) String text,
            @Size(max = 500) String reason,
            @Size(max = 256) String operationKey) {
    }

    /** Acceptance response for run control commands with optional {@code CancelResult} fields. */
    public record RunCommandResponse(
            String sessionId,
            String runId,
            String command,
            boolean accepted,
            String state,
            Boolean newlyRequested,
            Boolean terminal) {
    }

    /** Cumulative run budget and consumption snapshot. */
    public record RunBudgetView(
            Integer maxModelCalls,
            Integer maxToolCalls,
            Long maxTotalTokens,
            Long maxWallTimeSeconds,
            String maxCostAmount,
            String maxCostCurrency,
            int usedModelCalls,
            int usedToolCalls,
            long usedInputTokens,
            long usedOutputTokens,
            long usedTotalTokens,
            long elapsedMillis,
            String estimatedCostAmount,
            String estimatedCostCurrency,
            boolean unknownUsagePresent,
            boolean exhausted) {
    }

    /** Current context-window token accounting view. */
    public record ContextUsageView(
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

    /** Notice emitted when {@code LoopGuard} intervenes during a turn. */
    public record LoopGuardNoticeView(
            int turnIndex,
            String kind,
            String reason,
            String action,
            Instant at) {
    }

    /** Notice emitted when an input or output content guardrail intervenes. */
    public record GuardrailNoticeView(
            String stage,
            String guardrailName,
            String action,
            String reason,
            String excerpt,
            Instant at) {
    }

    /** Forwarded live event envelope emitted transiently from a child run to its parent. */
    public record SubRunLiveEventView(
            String childSessionId,
            String childRunId,
            String eventType,
            String summary,
            Instant at) {
    }

    /** Bounded slice or literal search result returned by {@code GET .../tool-outputs/{outputId}}. */
    public record ToolOutputSliceView(
            String outputId,
            String content,
            int startLine,
            int endLine,
            int totalLines,
            long totalBytes,
            boolean truncated,
            int totalMatches) {
    }

    /** Optional body accepted by {@code POST .../pause} and {@code POST .../resume}. */
    public record RunLifecycleReasonRequest(@Size(max = 500) String reason) {
    }

    /** Authoritative snapshot returned by {@code GET /api/v1/sessions/{sid}/runs/{rid}}. */
    public record RunSnapshotView(
            String sessionId,
            String runId,
            String state,
            String phase,
            long revision,
            String profileId,
            String model,
            String streamEpoch,
            long lastCursor,
            int activeTurn,
            int turnCount,
            Instant createdAt,
            Instant updatedAt,
            Instant completedAt,
            String errorCode,
            String errorMessage,
            RunBudgetView budget,
            ContextUsageView contextUsage,
            SuspensionBatchView suspension,
            List<ChildRunView> children,
            List<UnknownOutcomeView> unknownOutcomes,
            StructuredOutputView output,
            List<LoopGuardNoticeView> loopGuardNotices,
            List<GuardrailNoticeView> guardrailNotices,
            List<SubRunLiveEventView> forwardedSubRunEvents) {
        /** Backward-compatible constructor defaulting guardrail and sub-run live notices to empty. */
        public RunSnapshotView(
                String sessionId,
                String runId,
                String state,
                String phase,
                long revision,
                String profileId,
                String model,
                String streamEpoch,
                long lastCursor,
                int activeTurn,
                int turnCount,
                Instant createdAt,
                Instant updatedAt,
                Instant completedAt,
                String errorCode,
                String errorMessage,
                RunBudgetView budget,
                ContextUsageView contextUsage,
                SuspensionBatchView suspension,
                List<ChildRunView> children,
                List<UnknownOutcomeView> unknownOutcomes,
                StructuredOutputView output,
                List<LoopGuardNoticeView> loopGuardNotices) {
            this(
                    sessionId,
                    runId,
                    state,
                    phase,
                    revision,
                    profileId,
                    model,
                    streamEpoch,
                    lastCursor,
                    activeTurn,
                    turnCount,
                    createdAt,
                    updatedAt,
                    completedAt,
                    errorCode,
                    errorMessage,
                    budget,
                    contextUsage,
                    suspension,
                    children,
                    unknownOutcomes,
                    output,
                    loopGuardNotices,
                    List.of(),
                    List.of());
        }
    }

    /** Optional manual compaction request body. */
    public record CompactRequest(
            @Size(max = 2_000) String customInstructions,
            @Size(max = 256) String operationKey) {
    }

    /** Manual compaction outcome view with explicit four-state {@code status}. */
    public record CompactResponse(
            boolean compacted,
            String status,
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
    }

    /** Authorized attachment metadata with same-origin preview URL. */
    public record AttachmentMetaView(
            String attachmentId,
            String modality,
            String mimeType,
            String fileName,
            long sizeBytes,
            String previewUrl) {
    }

    /** Wrapper returned by {@code GET /api/v1/sessions/{sid}/runs/{rid}/suspension}. */
    public record SuspensionStatusResponse(boolean hasOpen, SuspensionBatchView batch) {
    }

    /** Unified suspension batch covering APPROVAL, INPUT, and CHILD_WAIT items. */
    public record SuspensionBatchView(
            String batchId,
            String runId,
            long revision,
            String state,
            Instant createdAt,
            Instant readyAt,
            Instant serverTime,
            List<SuspensionItemView> items) {
    }

    /** Approval-specific payload inside a suspension item. */
    public record ApprovalPayloadView(
            String toolCallId,
            String toolName,
            Map<String, Object> argumentSummary,
            String reason) {
    }

    /** Interactive input payload inside a suspension item. */
    public record InputPayloadView(
            String title,
            String description,
            Map<String, Object> schema) {
    }

    /** System-managed child-wait payload inside a suspension item. */
    public record ChildWaitPayloadView(
            List<String> childRunIds,
            boolean requireAll,
            long timeoutSeconds) {
    }

    /** External client-executed tool call payload inside a suspension item. */
    public record ExternalCallPayloadView(
            String toolCallId,
            String toolName,
            Map<String, Object> arguments,
            String executionTarget) {
    }

    /** One item inside a unified suspension batch. */
    public record SuspensionItemView(
            String itemId,
            int callIndex,
            String intentId,
            String kind,
            String state,
            Instant expiresAt,
            String answeredBy,
            Instant answeredAt,
            ApprovalPayloadView approval,
            InputPayloadView input,
            ChildWaitPayloadView childWait,
            Map<String, Object> answer,
            ExternalCallPayloadView externalCall) {
        /** Backward-compatible constructor omitting {@code externalCall}. */
        public SuspensionItemView(
                String itemId,
                int callIndex,
                String intentId,
                String kind,
                String state,
                Instant expiresAt,
                String answeredBy,
                Instant answeredAt,
                ApprovalPayloadView approval,
                InputPayloadView input,
                ChildWaitPayloadView childWait,
                Map<String, Object> answer) {
            this(
                    itemId,
                    callIndex,
                    intentId,
                    kind,
                    state,
                    expiresAt,
                    answeredBy,
                    answeredAt,
                    approval,
                    input,
                    childWait,
                    answer,
                    null);
        }
    }

    /** Submission body for {@code POST /api/v1/sessions/{sid}/runs/{rid}/suspension/items/{iid}}. */
    public record SuspensionSubmitRequest(
            @NotBlank @Size(max = 128) String batchId,
            @Min(0) long expectedRevision,
            @NotBlank @Size(max = 256) String operationKey,
            @Size(max = 32) String decision,
            @Size(max = 500) String reason,
            Map<String, Object> values,
            String externalContent,
            Boolean externalIsError,
            Map<String, Object> externalDetails) {
        /** Backward-compatible constructor for approval and input submissions. */
        public SuspensionSubmitRequest(
                String batchId,
                long expectedRevision,
                String operationKey,
                String decision,
                String reason,
                Map<String, Object> values) {
            this(batchId, expectedRevision, operationKey, decision, reason, values, null, null, null);
        }
    }

    /** Outcome returned after submitting one suspension item answer. */
    public record SuspensionSubmitResponse(
            String runId,
            String batchId,
            long revision,
            String batchState,
            String itemState,
            boolean becameReady,
            String streamEpoch,
            SuspensionBatchView batch) {
    }

    /** Built-in structured-output contract descriptor. */
    public record OutputContractView(
            String id,
            String name,
            String description,
            String strategy,
            int maxCorrectionAttempts,
            Map<String, Object> schema) {
    }

    /** Structured-output projection returned by {@code GET .../output} and run snapshots. */
    public record StructuredOutputView(
            String runId,
            String contractId,
            String contractName,
            String strategyUsed,
            int correctionAttempts,
            boolean valid,
            Map<String, Object> value,
            Map<String, Object> schema,
            String rawJson,
            List<String> violations,
            String finalEntryId) {
    }

    /** Request body for {@code POST /api/v1/sessions/{sid}/runs/{rid}/children}. */
    public record SpawnChildRequest(
            @NotBlank @Size(max = 20_000) String task,
            @Size(max = 128) String profileId,
            @Size(max = 2_000) String backgroundSummary,
            Boolean inheritContext,
            @Size(max = 128) String outputContractId) {
    }

    /** Child-run summary view. */
    public record ChildRunView(
            String childSessionId,
            String childRunId,
            String parentSessionId,
            String parentRunId,
            String profileId,
            String title,
            String state,
            String summary,
            String errorMessage,
            long durationMillis,
            Instant createdAt) {
    }

    /** Bounded wait request for {@code POST .../children/wait}. */
    public record ChildWaitRequestBody(
            List<String> childRunIds,
            Boolean requireAll,
            @Min(1) @Max(120) Integer timeoutSeconds) {
    }

    /** One awaited child outcome entry. */
    public record ChildOutcomeView(
            String childRunId,
            String state,
            String summaryText,
            String errorMessage) {
    }

    /** Response returned by {@code POST .../children/wait}. */
    public record ChildWaitResponse(boolean timedOut, List<ChildOutcomeView> outcomes) {
    }

    /** Request body for {@code POST .../children/{cid}/cancel}. */
    public record ChildCancelRequest(@Size(max = 500) String reason) {
    }

    /** Response returned by {@code POST .../children/{cid}/cancel} with truthful cancel state. */
    public record ChildCancelResponse(
            String childRunId,
            String state,
            boolean cancelled,
            boolean newlyRequested,
            boolean terminal) {
    }

    /** Real business ledger voucher joined into {@link UnknownOutcomeView}. */
    public record LedgerRecordView(
            String refundId,
            String orderId,
            String amount,
            String reason,
            String executionKey,
            Instant refundedAt) {
    }

    /** Ambiguous tool-outcome item joined with real ledger reconciliation evidence. */
    public record UnknownOutcomeView(
            String intentId,
            String batchId,
            int callIndex,
            String toolCallId,
            String toolName,
            String executionKey,
            String state,
            long revision,
            int attempt,
            Map<String, Object> argumentSummary,
            LedgerRecordView ledgerRecord,
            String reconciliationHint) {
    }

    /** Audited resolution command for {@code POST .../outcomes/{intentId}}. */
    public record ResolveOutcomeRequest(
            @NotBlank @Size(max = 128) String batchId,
            @Min(0) int callIndex,
            @Min(0) long expectedRevision,
            @NotBlank @Size(max = 32) String disposition,
            @NotBlank @Size(max = 500) String reason,
            @NotBlank @Size(max = 256) String operationKey,
            @Size(max = 4_000) String confirmedResultText) {
    }

    /** Redacted diagnostic snapshot returned by {@code GET /api/v1/runtime/diagnostics}. */
    public record RuntimeDiagnosticsView(
            String version,
            String instanceId,
            String storeKind,
            List<String> storeCapabilities,
            int activeSessions,
            int activeRuns,
            List<Object> profiles,
            List<Object> tools,
            List<Object> extensions,
            List<Object> validationIssues) {
    }

    /** Aggregated Micrometer + durable-store observability snapshot. */
    public record ObservabilitySummary(
            boolean available,
            Instant capturedAt,
            long activeRuns,
            long waitingRuns,
            long unknownOutcomeRuns,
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
            long compactionTokensSaved,
            String totalEstimatedCost) {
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
