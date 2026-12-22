/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalResolution;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalView;
import io.github.kongweiguang.ja.agent.domain.context.CompactionResult;
import io.github.kongweiguang.ja.agent.domain.context.ContextProjection;
import io.github.kongweiguang.ja.agent.domain.context.ContextUsage;
import io.github.kongweiguang.ja.agent.domain.session.CompactionDetails;
import io.github.kongweiguang.ja.agent.domain.session.CompactionPayload;
import io.github.kongweiguang.ja.agent.domain.session.EntryType;
import io.github.kongweiguang.ja.agent.domain.session.MessageCodec;
import io.github.kongweiguang.ja.agent.domain.session.SessionEntry;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.SessionTree;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.ai.domain.json.JsonArray;
import io.github.kongweiguang.ja.ai.domain.json.JsonBoolean;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.json.JsonString;
import io.github.kongweiguang.ja.ai.domain.json.JsonValue;
import io.github.kongweiguang.ja.ai.domain.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.domain.model.MediaModality;
import io.github.kongweiguang.ja.ai.domain.model.ModelCapabilities;
import io.github.kongweiguang.ja.demo.application.DemoCredentialResolver;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.application.RuntimeConfig;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalBatchView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalItemView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalResolutionView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.AttachmentMetaView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CapabilitiesResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildRunView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactionView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.McpCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ModelCapabilitiesView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OutputContractView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionContextView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionDetail;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionSummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillDetailResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCallView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeNode;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeResponse;
import io.github.kongweiguang.ja.mcp.domain.McpServerStatus;
import io.github.kongweiguang.ja.skills.domain.SkillDescriptor;
import io.github.kongweiguang.ja.skills.domain.SkillDocument;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Pure domain-to-transport projection keeping controllers thin and persistence details out of JSON.
 *
 * @author kongweiguang
 */
final class DemoViewMapper {
    private static final ObjectMapper VALUE_MAPPER = new ObjectMapper();

    /** Prevents instantiation of this mapper holder. */
    private DemoViewMapper() {
    }

    /** Maps non-secret runtime settings and the separately computed credential status. */
    static ConfigResponse config(
            RuntimeConfig config, DemoCredentialResolver.CredentialStatus credentialStatus) {
        return config(config, credentialStatus, null);
    }

    /** Maps non-secret runtime settings, credential status, and active model capabilities. */
    static ConfigResponse config(
            RuntimeConfig config,
            DemoCredentialResolver.CredentialStatus credentialStatus,
            ModelCapabilities capabilities) {
        return new ConfigResponse(
                config.mode(),
                config.provider(),
                config.api(),
                config.model(),
                config.endpoint(),
                credentialStatus.hasApiKey(),
                credentialStatus.apiKeySource(),
                credentialStatus.apiKeyMask(),
                config.thinkingLevel().name(),
                config.systemPrompt(),
                config.toolExecutionMode().name(),
                config.maxTurns(),
                modelCapabilities(capabilities),
                config.autoCompactEnabled(),
                config.contextWindowTokens(),
                config.outputReserveTokens(),
                config.autoCompactThreshold(),
                config.keepRecentTokens(),
                config.keepRecentTurns(),
                config.summaryMode(),
                config.observationPruningEnabled(),
                config.overflowRecoveryEnabled());
    }

    /** Maps tool schemas, skill descriptors, optional MCP health, and built-in output contracts. */
    static CapabilitiesResponse capabilities(
            List<AgentTool> tools, List<SkillDescriptor> skills, List<McpServerStatus> mcpServers) {
        return capabilities(tools, skills, mcpServers, null);
    }

    /** Maps tool schemas, skills, MCP health, output contracts, and active model capabilities. */
    static CapabilitiesResponse capabilities(
            List<AgentTool> tools,
            List<SkillDescriptor> skills,
            List<McpServerStatus> mcpServers,
            ModelCapabilities modelCapabilities) {
        return new CapabilitiesResponse(
                tools.stream().map(DemoViewMapper::tool).toList(),
                skills.stream().map(DemoViewMapper::skill).toList(),
                mcpServers.stream().map(DemoViewMapper::mcp).toList(),
                outputContracts(DemoOutputContracts.all()),
                modelCapabilities(modelCapabilities));
    }

    /**
     * Projects immutable model capabilities into a deterministically ordered transport view.
     *
     * <p>Sorting modalities by enum ordinal and MIME types lexicographically prevents flaky
     * snapshot diffs or needless UI updates across JVM runs.
     */
    static ModelCapabilitiesView modelCapabilities(ModelCapabilities capabilities) {
        if (capabilities == null) {
            return null;
        }
        List<String> modalities = capabilities.inputModalities().stream()
                .sorted(Comparator.comparingInt(MediaModality::ordinal))
                .map(MediaModality::name)
                .toList();
        List<String> mimeTypes = capabilities.allowedMimeTypes().stream()
                .sorted()
                .toList();
        AttachmentLimits limits = capabilities.attachmentLimits();
        return new ModelCapabilitiesView(
                capabilities.tools(),
                capabilities.nativeJsonSchema(),
                capabilities.nativeJsonSchemaWithTools(),
                capabilities.namedToolChoice(),
                modalities,
                mimeTypes,
                limits.maxFileBytes(),
                limits.maxRequestBytes(),
                limits.maxAttachmentsPerMessage(),
                limits.maxAttachmentsPerRequest());
    }

    /** Maps one tool definition and its explicit execution flags. */
    private static ToolCapability tool(AgentTool tool) {
        return new ToolCapability(
                tool.definition().name(),
                tool.definition().description(),
                tool.flags().readOnly(),
                tool.flags().concurrencySafe(),
                tool.flags().requiresApproval(),
                JsonViews.toJava(tool.definition().parameters()));
    }

    /** Maps one skill descriptor without loading its body. */
    private static SkillCapability skill(SkillDescriptor descriptor) {
        return new SkillCapability(
                descriptor.name(), descriptor.description(), descriptor.sourceId(), descriptor.tags());
    }

    /** Maps one optional MCP status with a string endpoint. */
    private static McpCapability mcp(McpServerStatus status) {
        return new McpCapability(
                status.serverId(),
                safeEndpoint(status.endpoint()),
                status.available(),
                status.toolCount(),
                safeError(status.errorMessage()));
    }

    /** Removes URL credentials, query strings, and fragments from optional MCP diagnostics. */
    private static String safeEndpoint(URI endpoint) {
        if (endpoint == null) {
            return "";
        }
        try {
            return new URI(
                    endpoint.getScheme(), null, endpoint.getHost(), endpoint.getPort(),
                    endpoint.getPath(), null, null).toString();
        } catch (URISyntaxException ignored) {
            return "";
        }
    }

    /** Redacts credential-shaped optional integration errors and bounds their cardinality. */
    private static String safeError(String value) {
        if (value == null || value.isBlank()) {
            return value;
        }
        return SafeText.clean(value, 300);
    }

    /** Maps a complete skill document for the explicit skill-detail endpoint. */
    static SkillDetailResponse skillDetail(SkillDocument document) {
        SkillDescriptor descriptor = document.descriptor();
        return new SkillDetailResponse(
                descriptor.name(), descriptor.description(), descriptor.tags(), document.body());
    }

    /** Maps a fresh session header and active-path message count with idle Phase 8 defaults. */
    static SessionSummary summary(AgentSession session, String activeRunId) {
        return summary(session, activeRunId, null, null, 0);
    }

    /** Maps a session header including suspended run identity, run state, and pending approvals. */
    static SessionSummary summary(
            AgentSession session,
            String activeRunId,
            String suspendedRunId,
            String runState,
            int pendingApprovalCount) {
        SessionSnapshot snapshot = session.snapshot();
        int messageCount = (int) session.tree().activePath().stream()
                .filter(entry -> entry.type() == EntryType.MESSAGE)
                .count();
        return new SessionSummary(
                snapshot.sessionId(),
                snapshot.title(),
                snapshot.version(),
                snapshot.tipEntryId(),
                messageCount,
                activeRunId,
                suspendedRunId,
                runState,
                pendingApprovalCount,
                snapshot.createdAt(),
                snapshot.updatedAt());
    }

    /** Maps only the active root-to-tip path with Phase 8 fields left empty for legacy callers. */
    static SessionDetail detail(AgentSession session, String activeRunId) {
        return detail(session, activeRunId, null, null, null, List.of());
    }

    /** Maps the active conversation path with approval, attachment, structured, and child projections. */
    static SessionDetail detail(
            AgentSession session,
            String activeRunId,
            String suspendedRunId,
            String runState,
            io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView pendingApproval,
            List<ChildRunView> children) {
        return detail(
                session, activeRunId, suspendedRunId, runState, approvalBatch(pendingApproval),
                children, Map.of(), null, null);
    }

    /** Maps one recovery-complete detail with exact structured messages and operation identity. */
    static SessionDetail detail(
            AgentSession session,
            String activeRunId,
            String suspendedRunId,
            String runState,
            ApprovalBatchView pendingApproval,
            List<ChildRunView> children,
            Map<String, StructuredOutputView> structuredOutputs,
            String streamEpoch,
            String activeOperationKey) {
        return detail(
                session, activeRunId, suspendedRunId, runState, pendingApproval, children,
                structuredOutputs, streamEpoch, activeOperationKey, null);
    }

    /**
     * Maps one recovery-complete detail including the explicit eligible parent run for delegation.
     *
     * <p>The {@code eligibleParentRunId} is resolved atomically from the session run snapshot:
     * active run first, then suspended run, then the latest non-cancelled durable run. It is null
     * only when the session has never had any run, so manual child delegation always has a truthful
     * parent target after any completed chat.
     */
    static SessionDetail detail(
            AgentSession session,
            String activeRunId,
            String suspendedRunId,
            String runState,
            ApprovalBatchView pendingApproval,
            List<ChildRunView> children,
            Map<String, StructuredOutputView> structuredOutputs,
            String streamEpoch,
            String activeOperationKey,
            String eligibleParentRunId) {
        return detail(
                session, activeRunId, suspendedRunId, runState, pendingApproval, children,
                structuredOutputs, streamEpoch, activeOperationKey, eligibleParentRunId, false);
    }

    /**
     * Maps one recovery-complete detail including eligible parent run and the {@code hasRuns}
     * flag indicating whether the session has any live or durable run at all.
     */
    static SessionDetail detail(
            AgentSession session,
            String activeRunId,
            String suspendedRunId,
            String runState,
            ApprovalBatchView pendingApproval,
            List<ChildRunView> children,
            Map<String, StructuredOutputView> structuredOutputs,
            String streamEpoch,
            String activeOperationKey,
            String eligibleParentRunId,
            boolean hasRuns) {
        SessionTree tree = session.tree();
        SessionSnapshot snapshot = tree.snapshot();
        Map<String, StructuredOutputView> outputs = structuredOutputs == null
                ? Map.of()
                : structuredOutputs;
        return new SessionDetail(
                snapshot.sessionId(),
                snapshot.title(),
                snapshot.version(),
                snapshot.tipEntryId(),
                activeRunId,
                suspendedRunId,
                runState,
                pendingApproval,
                tree.activePath().stream()
                        .map(entry -> message(entry, snapshot.sessionId(), outputs))
                        .toList(),
                children == null ? List.of() : List.copyOf(children),
                streamEpoch,
                activeOperationKey,
                eligibleParentRunId,
                hasRuns);
    }

    /** Maps every appended node and marks exactly the current active path. */
    static TreeResponse tree(AgentSession session) {
        SessionTree tree = session.tree();
        String sessionId = tree.snapshot().sessionId();
        Set<String> active = tree.activePath().stream()
                .map(SessionEntry::id)
                .collect(Collectors.toCollection(HashSet::new));
        List<TreeNode> nodes = tree.allEntries().stream()
                .map(entry -> node(entry, active.contains(entry.id()), sessionId))
                .toList();
        return new TreeResponse(sessionId, tree.snapshot().tipEntryId(), nodes);
    }

    /** Maps one tree node with a bounded preview and stable revision metadata. */
    private static TreeNode node(SessionEntry entry, boolean onActivePath, String sessionId) {
        MessageView message = message(entry, sessionId);
        String preview = message.text();
        if (preview == null || preview.isBlank()) {
            preview = message.thinking();
        }
        if ((preview == null || preview.isBlank()) && !message.toolCalls().isEmpty()) {
            preview = message.toolCalls().stream()
                    .map(ToolCallView::name)
                    .collect(Collectors.joining(", "));
        }
        if ((preview == null || preview.isBlank()) && message.compaction() != null) {
            preview = message.compaction().summary();
        }
        return new TreeNode(
                entry.id(),
                entry.parentId(),
                entry.revision(),
                entry.type().name(),
                message.role(),
                clip(preview == null ? "" : preview, 160),
                onActivePath,
                entry.createdAt());
    }

    /**
     * Maps a persisted entry without materializing attachment payloads.
     *
     * <p>Message payloads are decoded structurally so {@code type=attachment} references never need
     * an {@code AttachmentResolver}; attachment metadata comes from {@link
     * MessageCodec#extractAttachmentRefs(JsonValue)} and preview URLs always remain session-scoped.
     */
    static MessageView message(SessionEntry entry, String sessionId) {
        return message(entry, sessionId, Map.of());
    }

    /** Maps one entry and attaches structured output only to its exact final assistant entry. */
    static MessageView message(
            SessionEntry entry,
            String sessionId,
            Map<String, StructuredOutputView> structuredOutputs) {
        if (entry.type() == EntryType.COMPACTION) {
            CompactionPayload payload = CompactionPayload.fromJson(entry.payload());
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "compaction", null, null,
                    List.of(), List.of(), null, null, false, 0L, compaction(payload), null,
                    entry.createdAt());
        }
        if (entry.type() != EntryType.MESSAGE) {
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "system", null, null,
                    List.of(), List.of(), null, null, false, 0L, null, null, entry.createdAt());
        }
        JsonObject payload = requirePayload(entry);
        String messageType = textField(payload.get("type"));
        List<AttachmentMetaView> attachments = attachmentViews(entry, sessionId);
        if ("user".equals(messageType)) {
            return messageView(entry, "user", textFromContent(payload), null, List.of(),
                    attachments, null, null, false, 0L, null, null);
        }
        if ("assistant".equals(messageType)) {
            boolean isError = textField(payload.get("errorMessage")) != null;
            return messageView(
                    entry, "assistant", textFromContent(payload), thinkingFromContent(payload),
                    toolCalls(payload), attachments, null, null, isError,
                    durationMillis(textField(payload.get("duration"))), null,
                    structuredOutputs == null ? null : structuredOutputs.get(entry.id()));
        }
        if ("tool-result".equals(messageType)) {
            return messageView(
                    entry, "tool", textFromContent(payload), null, List.of(), attachments,
                    textField(payload.get("toolCallId")),
                    textField(payload.get("toolName")),
                    booleanField(payload.get("isError")),
                    durationMillis(textField(payload.get("duration"))),
                    null,
                    null);
        }
        if ("system".equals(messageType)) {
            return messageView(
                    entry, "system", textField(payload.get("content")), null, List.of(),
                    attachments, null, null, false, 0L, null, null);
        }
        throw new IllegalArgumentException("Unsupported persisted message type");
    }

    /** Creates a complete message view with nulls for fields not applicable to the variant. */
    private static MessageView messageView(
            SessionEntry entry,
            String role,
            String text,
            String thinking,
            List<ToolCallView> calls,
            List<AttachmentMetaView> attachments,
            String toolCallId,
            String toolName,
            boolean isError,
            long durationMillis,
            CompactionView compaction,
            StructuredOutputView structuredOutput) {
        return new MessageView(
                entry.id(), entry.parentId(), entry.type().name(), role, text, thinking, calls,
                attachments, toolCallId, toolName, isError, durationMillis, compaction,
                structuredOutput, entry.createdAt());
    }

    /** Extracts durable attachment references and projects them to same-origin preview metadata. */
    private static List<AttachmentMetaView> attachmentViews(SessionEntry entry, String sessionId) {
        if (entry.type() != EntryType.MESSAGE) {
            return List.of();
        }
        return MessageCodec.extractAttachmentRefs(entry.payload()).stream()
                .map(reference -> new AttachmentMetaView(
                        reference.attachmentId(),
                        reference.modality().name(),
                        reference.mimeType(),
                        reference.fileName(),
                        reference.sizeBytes(),
                        "/api/v1/sessions/" + encodePath(sessionId)
                                + "/attachments/" + encodePath(reference.attachmentId())))
                .toList();
    }

    /** Requires a persisted message payload to be a JSON object. */
    private static JsonObject requirePayload(SessionEntry entry) {
        if (entry.payload() instanceof JsonObject object) {
            return object;
        }
        throw new IllegalArgumentException("Persisted message payload must be an object");
    }

    /** Reads a string JSON field or returns null for absent/null/other JSON types. */
    private static String textField(JsonValue value) {
        return value instanceof JsonString string ? string.value() : null;
    }

    /** Reads a boolean JSON field or returns false when absent. */
    private static boolean booleanField(JsonValue value) {
        return value instanceof JsonBoolean bool && bool.value();
    }

    /** Returns persisted content blocks from a message payload, tolerating system string content. */
    private static List<JsonValue> contentBlocks(JsonObject payload) {
        return payload.get("content") instanceof JsonArray array ? array.values() : List.of();
    }

    /** Concatenates visible text blocks in original order. */
    private static String textFromContent(JsonObject payload) {
        StringBuilder text = new StringBuilder();
        for (JsonValue blockValue : contentBlocks(payload)) {
            if (blockValue instanceof JsonObject block
                    && "text".equals(textField(block.get("type")))) {
                String value = textField(block.get("text"));
                if (value != null) {
                    text.append(value);
                }
            }
        }
        return text.toString();
    }

    /** Concatenates assistant thinking blocks in original order. */
    private static String thinkingFromContent(JsonObject payload) {
        StringBuilder thinking = new StringBuilder();
        for (JsonValue blockValue : contentBlocks(payload)) {
            if (blockValue instanceof JsonObject block
                    && "thinking".equals(textField(block.get("type")))) {
                String value = textField(block.get("thinking"));
                if (value != null) {
                    thinking.append(value);
                }
            }
        }
        return thinking.toString();
    }

    /** Maps persisted tool-call blocks without touching attachment blocks. */
    private static List<ToolCallView> toolCalls(JsonObject payload) {
        List<ToolCallView> calls = new ArrayList<>();
        for (JsonValue blockValue : contentBlocks(payload)) {
            if (!(blockValue instanceof JsonObject block)
                    || !"tool-call".equals(textField(block.get("type")))) {
                continue;
            }
            JsonValue arguments = block.get("arguments");
            calls.add(new ToolCallView(
                    textField(block.get("id")),
                    textField(block.get("name")),
                    arguments == null
                            ? null
                            : toPlainStringValue(JsonViews.toJava(arguments))));
        }
        return calls;
    }

    /** Parses a persisted ISO-8601 duration, defaulting to zero when absent or malformed. */
    private static long durationMillis(String isoDuration) {
        if (isoDuration == null || isoDuration.isBlank()) {
            return 0L;
        }
        try {
            return Duration.parse(isoDuration).toMillis();
        } catch (RuntimeException ignored) {
            return 0L;
        }
    }

    /** Maps the compaction payload and optional extended details to the transport shape. */
    private static CompactionView compaction(CompactionPayload payload) {
        CompactionDetails details = payload.details();
        return new CompactionView(
                payload.summary(),
                payload.firstKeptEntryId(),
                payload.tokensBefore(),
                payload.tokensAfter(),
                details == null ? null : details.trigger(),
                details == null ? null : details.strategy(),
                details == null ? null : details.splitTurn(),
                details == null ? null : details.removedMessages(),
                details == null ? null : details.retainedMessages(),
                details == null ? null : details.durationMillis(),
                details == null ? null : details.customInstructions());
    }

    /** Maps a rich compaction outcome, including skip reasons and saved-token diagnostics. */
    static CompactResponse compactionResult(CompactionResult result, String trigger) {
        if (result instanceof CompactionResult.Applied applied) {
            CompactionPayload payload = applied.payload();
            CompactionDetails details = payload.details();
            long saved = Math.max(0L, payload.tokensBefore() - payload.tokensAfter());
            return new CompactResponse(
                    true,
                    payload.summary(),
                    payload.tokensBefore(),
                    payload.tokensAfter(),
                    applied.entryId(),
                    payload.firstKeptEntryId(),
                    "APPLIED",
                    null,
                    applied.trigger().name(),
                    details == null ? null : details.strategy(),
                    details == null ? null : details.splitTurn(),
                    details == null ? null : details.removedMessages(),
                    details == null ? null : details.retainedMessages(),
                    saved,
                    details == null ? null : details.durationMillis());
        }
        CompactionResult.Skipped skipped = (CompactionResult.Skipped) result;
        long effectiveTokens = skipped.usage().effectiveInputTokens();
        return new CompactResponse(
                false,
                "",
                effectiveTokens,
                effectiveTokens,
                null,
                null,
                skipReasonMessage(skipped.reason()),
                skipped.reason().name(),
                trigger,
                null,
                null,
                null,
                null,
                0L,
                null);
    }

    /** Maps an optional legacy manual compaction result, using zero accounting when skipped. */
    static CompactResponse compactionResult(Optional<CompactionPayload> payload) {
        return payload.map(value -> {
                    CompactionDetails details = value.details();
                    return new CompactResponse(
                            true,
                            value.summary(),
                            value.tokensBefore(),
                            value.tokensAfter(),
                            null,
                            value.firstKeptEntryId(),
                            "APPLIED",
                            null,
                            details == null ? null : details.trigger(),
                            details == null ? null : details.strategy(),
                            details == null ? null : details.splitTurn(),
                            details == null ? null : details.removedMessages(),
                            details == null ? null : details.retainedMessages(),
                            Math.max(0L, value.tokensBefore() - value.tokensAfter()),
                            details == null ? null : details.durationMillis());
                })
                .orElseGet(() -> new CompactResponse(false, "", 0L, 0L));
    }

    /**
     * Projects one session's live context-window usage and active vs compacted message counts.
     *
     * <p>Reuses {@link ContextProjection#effectiveHistory(SessionTree)} so message counts match
     * the exact boundary sent to providers without duplicating boundary resolution logic.
     */
    static SessionContextView sessionContext(AgentSession session, RuntimeConfig config) {
        SessionTree tree = session.tree();
        ContextUsage usage = session.contextUsage();
        ContextProjection.EffectiveHistory effective = new ContextProjection().effectiveHistory(tree);
        int totalMessages = (int) tree.activePath().stream()
                .filter(entry -> entry.type() == EntryType.MESSAGE)
                .count();
        int activeMessages = (int) effective.effectiveEntries().stream()
                .filter(entry -> entry.type() == EntryType.MESSAGE)
                .count();
        int compactedMessages = Math.max(0, totalMessages - activeMessages);
        return new SessionContextView(
                usage.systemTokens(),
                usage.toolSchemaTokens(),
                usage.responseSchemaTokens(),
                usage.conversationTokens(),
                usage.toolObservationTokens(),
                usage.attachmentTokens(),
                usage.effectiveInputTokens(),
                usage.inputLimitTokens(),
                usage.triggerTokens(),
                usage.targetTokens(),
                usage.contextWindowTokens(),
                usage.outputReserveTokens(),
                usage.utilizationRatio(),
                usage.source().name(),
                usage.latestCompactionEntryId(),
                usage.compactionCount(),
                config.autoCompactEnabled(),
                config.summaryMode(),
                activeMessages,
                compactedMessages);
    }

    /** Translates compaction skip reasons into concise user-facing Chinese messages. */
    private static String skipReasonMessage(CompactionResult.SkipReason reason) {
        return switch (reason) {
            case DISABLED -> "当前策略已禁用上下文压缩";
            case BELOW_THRESHOLD -> "当前上下文用量未达到自动压缩阈值";
            case NOTHING_TO_COMPACT -> "没有可压缩的更早对话记录";
            case NO_SAFE_BOUNDARY -> "当前没有可安全切割的回合边界（需保留完整工具调用对）";
            case ALREADY_COMPACTED -> "该边界已经完成压缩，无需重复执行";
            case NO_TOKEN_GAIN -> "压缩摘要不会减少上下文 Token 数，已跳过";
        };
    }

    /** Maps one domain approval batch into the frozen transport shape. */
    static ApprovalBatchView approvalBatch(
            io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView batch) {
        return approvalBatch(batch, null);
    }

    /** Maps a batch with its authoritative durable state; legacy callers derive an open state. */
    static ApprovalBatchView approvalBatch(
            io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView batch,
            ApprovalBatchStatus durableState) {
        if (batch == null) {
            return null;
        }
        String state = durableState != null
                ? durableState.name()
                : batch.approvals().stream().anyMatch(item -> item.status() == ApprovalStatus.PENDING)
                        ? "WAITING"
                        : "READY";
        return new ApprovalBatchView(
                batch.batchId(),
                batch.runId(),
                batch.batchVersion(),
                batch.expectedSessionVersion(),
                batch.serverTime(),
                batch.approvals().stream().map(DemoViewMapper::approvalItem).toList(),
                state);
    }

    /** Maps one approval request with a redacted argument summary and optional resolution. */
    private static ApprovalItemView approvalItem(ApprovalView view) {
        Map<String, Object> argumentSummary = toMap(view.request().argumentSummary());
        return new ApprovalItemView(
                view.request().approvalId(),
                view.request().batchId(),
                view.request().toolCallId(),
                view.request().toolName(),
                view.request().reason(),
                argumentSummary == null ? Map.of() : argumentSummary,
                view.status().name(),
                view.request().createdAt(),
                view.request().expiresAt(),
                view.resolution() == null ? null : approvalResolution(view.resolution()));
    }

    /** Maps one recorded approval decision and its authenticated owner. */
    private static ApprovalResolutionView approvalResolution(ApprovalResolution resolution) {
        return new ApprovalResolutionView(
                resolution.approvalId(),
                resolution.decision().name(),
                resolution.decidedBy(),
                resolution.reason(),
                resolution.decidedAt());
    }

    /** Maps built-in structured-output registrations into display templates with real schemas. */
    static List<OutputContractView> outputContracts(List<DemoOutputContracts.Registration> registrations) {
        return registrations.stream().map(DemoViewMapper::outputContract).toList();
    }

    /** Maps one registered output contract and its generated JSON Schema. */
    private static OutputContractView outputContract(DemoOutputContracts.Registration registration) {
        Map<String, Object> schema = toMap(registration.contract().schema());
        return new OutputContractView(
                registration.id(),
                registration.name(),
                registration.description(),
                registration.contract().strategy().name(),
                registration.contract().maxCorrectionAttempts(),
                schema == null ? Map.of() : schema);
    }

    /** Maps a validated structured-output snapshot into its transport projection. */
    static StructuredOutputView structuredOutput(
            String runId,
            String finalEntryId,
            String contractId,
            String contractName,
            Object strategyUsed,
            int correctionAttempts,
            boolean valid,
            Object value,
            Object schema,
            String rawJson) {
        String strategy = strategyUsed == null || strategyUsed.toString().isBlank()
                ? "AUTO"
                : strategyUsed.toString();
        return new StructuredOutputView(
                runId,
                finalEntryId,
                contractId,
                contractName,
                strategy,
                correctionAttempts,
                valid,
                toMap(value),
                toMap(schema),
                rawJson);
    }

    /** Maps one application snapshot without allowing a null strategy onto the wire. */
    static StructuredOutputView structuredOutput(
            DemoRuntimeManager.StructuredOutputSnapshot snapshot) {
        return structuredOutput(
                snapshot.runId(),
                snapshot.finalEntryId(),
                snapshot.contractId(),
                snapshot.contractName(),
                snapshot.strategyUsed(),
                snapshot.correctionAttempts(),
                snapshot.valid(),
                snapshot.value(),
                snapshot.schema(),
                snapshot.rawJson());
    }

    /** Maps one child-run snapshot into the collaboration card projection. */
    static ChildRunView childRun(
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
        return new ChildRunView(
                childSessionId,
                childRunId,
                parentSessionId,
                parentRunId,
                title,
                state,
                turns,
                summary,
                errorMessage,
                durationMillis,
                createdAt);
    }

    /** Converts a domain JSON value, Java map, or typed record/map into a string-keyed map view. */
    private static Map<String, Object> toMap(Object value) {
        if (value == null) {
            return null;
        }
        Object converted = value;
        if (value instanceof JsonValue jsonValue) {
            converted = JsonViews.toJava(jsonValue);
        }
        if (converted instanceof Map<?, ?> map) {
            Map<String, Object> result = new LinkedHashMap<>();
            map.forEach((key, item) -> result.put(String.valueOf(key), toPlainStringValue(item)));
            return result;
        }
        if (value instanceof String || value instanceof Number || value instanceof Boolean) {
            return null;
        }
        Map<String, Object> mapped = VALUE_MAPPER.convertValue(
                value, new TypeReference<LinkedHashMap<String, Object>>() {
                });
        if (mapped == null) {
            return null;
        }
        Map<String, Object> result = new LinkedHashMap<>();
        mapped.forEach((key, item) -> result.put(key, toPlainStringValue(item)));
        return result;
    }

    /**
     * Recursively converts {@link BigDecimal} values to plain decimal strings.
     *
     * <p>Monetary fields must never cross the API boundary as JSON numbers because JavaScript
     * {@code JSON.parse()} loses precision on large decimals. Nested maps and lists are processed
     * recursively so every {@code BigDecimal} at any depth becomes a {@code toPlainString()} value.
     */
    private static Object toPlainStringValue(Object value) {
        if (value instanceof java.math.BigDecimal decimal) {
            return decimal.toPlainString();
        }
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> result = new LinkedHashMap<>();
            map.forEach((key, item) -> result.put(String.valueOf(key), toPlainStringValue(item)));
            return result;
        }
        if (value instanceof List<?> list) {
            List<Object> result = new ArrayList<>(list.size());
            list.forEach(item -> result.add(toPlainStringValue(item)));
            return result;
        }
        return value;
    }

    /** Encodes one URL path segment without changing ordinary identifiers. */
    private static String encodePath(String value) {
        if (value == null) {
            return "";
        }
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    /** Clips previews by Unicode code point rather than splitting surrogate pairs. */
    private static String clip(String value, int maximum) {
        if (value.codePointCount(0, value.length()) <= maximum) {
            return value;
        }
        return value.substring(0, value.offsetByCodePoints(0, maximum)) + "…";
    }
}
