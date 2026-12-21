/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;

/**
 * Frozen REST transport DTOs with validation and an explicit write-only credential boundary.
 *
 * @author kongweiguang
 */
public final class DemoApiModels {
    /** Prevents instantiation of this DTO holder. */
    private DemoApiModels() {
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
            int maxTurns) {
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
            Boolean clearApiKey) {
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
                    + ")";
        }
    }

    /** Connection-probe outcome; failures are data so the UI can display them without an exception. */
    public record ConfigTestResponse(
            boolean ok, long latencyMs, String model, String reply, String error) {
    }

    /** Lightweight application health projection. */
    public record HealthResponse(String status, String javaVersion, String store, int activeRuns) {
    }

    /** Tool, Skill, and MCP capability directory. */
    public record CapabilitiesResponse(
            List<ToolCapability> tools,
            List<SkillCapability> skills,
            List<McpCapability> mcpServers) {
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

    /** Session list item. */
    public record SessionSummary(
            String sessionId,
            String title,
            long version,
            String tipEntryId,
            int messageCount,
            String activeRunId,
            Instant createdAt,
            Instant updatedAt) {
    }

    /** Active-path session detail. */
    public record SessionDetail(
            String sessionId,
            String title,
            long version,
            String tipEntryId,
            String activeRunId,
            List<MessageView> messages) {
    }

    /** Frontend-friendly message projection, including tool and compaction variants. */
    public record MessageView(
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
    }

    /** Safe tool-call arguments projected from domain JSON. */
    public record ToolCallView(String id, String name, Object arguments) {
    }

    /** Append-only compaction boundary. */
    public record CompactionView(
            String summary, String firstKeptEntryId, long tokensBefore, long tokensAfter) {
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

    /** Prompt and optional idempotency key for a two-step run. */
    public record RunRequest(
            @NotBlank @Size(max = 20_000) String text,
            @Size(max = 256) String operationKey) {
    }

    /** Accepted asynchronous run handle. */
    public record RunAccepted(String runId, String sessionId, String state) {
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

    /** Manual compaction outcome. */
    public record CompactResponse(
            boolean compacted, String summary, long tokensBefore, long tokensAfter) {
    }
}
