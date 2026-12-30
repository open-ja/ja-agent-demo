/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.AgentSession;
import io.github.kongweiguang.ja.agent.context.CompactionOutcome;
import io.github.kongweiguang.ja.agent.context.CompactionStatus;
import io.github.kongweiguang.ja.agent.context.ContextUsage;
import io.github.kongweiguang.ja.agent.governance.MoneyAmount;
import io.github.kongweiguang.ja.agent.governance.RunAccounting;
import io.github.kongweiguang.ja.agent.governance.RunBudget;
import io.github.kongweiguang.ja.agent.execution.intent.ToolIntent;
import io.github.kongweiguang.ja.agent.profile.RunProfile;
import io.github.kongweiguang.ja.agent.profile.RuntimeDescription;
import io.github.kongweiguang.ja.agent.profile.ValidationIssue;
import io.github.kongweiguang.ja.agent.profile.ValidationReport;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.context.CompactionDetails;
import io.github.kongweiguang.ja.agent.context.CompactionPayload;
import io.github.kongweiguang.ja.agent.session.EntryType;
import io.github.kongweiguang.ja.agent.store.codec.MessageCodec;
import io.github.kongweiguang.ja.agent.session.SessionEntry;
import io.github.kongweiguang.ja.agent.session.SessionReadView;
import io.github.kongweiguang.ja.agent.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.session.SessionTree;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.suspension.ApprovalAnswer;
import io.github.kongweiguang.ja.agent.suspension.ApprovalRequest;
import io.github.kongweiguang.ja.agent.suspension.ChildOutcomeSummary;
import io.github.kongweiguang.ja.agent.suspension.ChildWaitRequest;
import io.github.kongweiguang.ja.agent.suspension.ChildWaitResult;
import io.github.kongweiguang.ja.agent.suspension.DefaultApprovalArgumentProjector;
import io.github.kongweiguang.ja.agent.suspension.ExternalCallAnswer;
import io.github.kongweiguang.ja.agent.suspension.ExternalCallRequest;
import io.github.kongweiguang.ja.agent.suspension.InputRequest;
import io.github.kongweiguang.ja.agent.suspension.InputSubmission;
import io.github.kongweiguang.ja.agent.suspension.SuspensionAnswer;
import io.github.kongweiguang.ja.agent.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.suspension.SuspensionItem;
import io.github.kongweiguang.ja.agent.suspension.SuspensionKind;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ToolOutputSlice;
import io.github.kongweiguang.ja.ai.error.SensitiveDataSanitizer;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonArray;
import io.github.kongweiguang.ja.ai.json.JsonBoolean;
import io.github.kongweiguang.ja.ai.json.JsonCodec;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.json.JsonString;
import io.github.kongweiguang.ja.ai.json.JsonValue;
import io.github.kongweiguang.ja.ai.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.Usage;
import io.github.kongweiguang.ja.demo.application.DemoCredentialResolver;
import io.github.kongweiguang.ja.demo.application.DemoRunStateProjector;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.application.RuntimeConfig;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ApprovalPayloadView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.AttachmentMetaView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.BudgetSummaryView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CapabilitiesResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildOutcomeView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildRunView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ChildWaitPayloadView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactionView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ContextUsageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ExternalCallPayloadView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.GuardrailNoticeView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.InputPayloadView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.LedgerRecordView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.LoopGuardNoticeView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.McpCapabilityView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ModelCapabilitiesView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OutputContractView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ProfileSummaryView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ProtocolCapabilityView;
import io.github.kongweiguang.ja.protocol.ProtocolAdapter;
import io.github.kongweiguang.ja.protocol.ProtocolAdapterRegistry;
import io.github.kongweiguang.ja.protocol.agui.AgUiProtocolAdapter;
import io.github.kongweiguang.ja.protocol.aisdk.AiSdkProtocolAdapter;
import io.github.kongweiguang.ja.protocol.anthropic.AnthropicMessagesProtocolAdapter;
import io.github.kongweiguang.ja.protocol.gemini.GeminiProtocolAdapter;
import io.github.kongweiguang.ja.protocol.openai.OpenAiChatProtocolAdapter;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunBudgetView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RunSnapshotView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RuntimeDiagnosticsView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionDetail;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionSummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillDetailResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.StructuredOutputView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SubRunLiveEventView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SuspensionBatchView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SuspensionItemView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCallView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolOutputSliceView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeNode;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.UnknownOutcomeView;
import io.github.kongweiguang.ja.skills.SkillDescriptor;
import io.github.kongweiguang.ja.skills.SkillDocument;
import java.math.BigDecimal;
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
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Pure domain-to-transport mapper keeping controllers thin and persistence details out of JSON.
 *
 * @author kongweiguang
 */
final class DemoViewMapper {
    private static final ObjectMapper VALUE_MAPPER = new ObjectMapper();
    private static final JsonCodec JSON_CODEC = new JacksonJsonCodec();

    /** Prevents instantiation of this static mapper. */
    private DemoViewMapper() {
    }

    /** Maps a registered {@link RunProfile} to the frozen {@link ProfileSummaryView}. */
    static ProfileSummaryView profile(RunProfile profile) {
        RunBudget budget = profile.defaultBudget();
        BudgetSummaryView budgetSummary = budget == null ? null : new BudgetSummaryView(
                budget.maxModelCalls(),
                budget.maxToolCalls(),
                budget.maxTotalTokens(),
                budget.maxActiveDuration() == null ? null : budget.maxActiveDuration().toSeconds(),
                budget.maxCost() == null ? null : budget.maxCost().amount().toPlainString(),
                budget.maxCost() == null ? null : budget.maxCost().currency());
        return new ProfileSummaryView(
                profile.id(),
                profile.displayName(),
                profile.description(),
                profile.defaultModel().model(),
                profile.candidateModels().stream().map(ref -> ref.provider() + ":" + ref.model()).toList(),
                profile.allowedTools().stream().sorted().toList(),
                profile.mcpServerIds().stream().sorted().toList(),
                profile.defaultOutputContractId(),
                profile.thinkingLevel().name(),
                budgetSummary);
    }

    /** Maps a non-secret configuration snapshot and active model capabilities. */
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
                config.authenticationMode(),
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

    /** Maps the complete capabilities snapshot including deferred tool search and protocol adapters. */
    static CapabilitiesResponse capabilities(
            List<AgentTool> tools,
            List<SkillDescriptor> skills,
            List<DemoRuntimeManager.McpServerSnapshot> mcpServers,
            ModelCapabilities modelCapabilities,
            boolean toolSearchEnabled,
            ProtocolAdapterRegistry protocolRegistry) {
        return new CapabilitiesResponse(
                tools.stream().map(DemoViewMapper::tool).toList(),
                skills.stream().map(DemoViewMapper::skill).toList(),
                mcpServers.stream().map(DemoViewMapper::mcp).toList(),
                outputContracts(DemoOutputContracts.all()),
                modelCapabilities(modelCapabilities),
                toolSearchEnabled,
                protocolCapabilities(protocolRegistry));
    }

    /**
     * Builds the ordered list of protocol-gateway adapters matching the frozen Studio contract.
     *
     * <p>When a {@link ProtocolAdapterRegistry} is supplied, {@code streaming} content types and
     * {@code nonStreaming} flags are cross-checked against registered adapter instances.
     */
    static List<ProtocolCapabilityView> protocolCapabilities(ProtocolAdapterRegistry registry) {
        Map<String, String> aiSdkHeaders = new LinkedHashMap<>();
        aiSdkHeaders.put(
                AiSdkProtocolAdapter.STREAM_PROTOCOL_HEADER,
                AiSdkProtocolAdapter.STREAM_PROTOCOL_VERSION);
        aiSdkHeaders.put("Cache-Control", "no-cache");
        List<ProtocolCapabilityView> entries = new ArrayList<>(5);
        entries.add(protocolEntry(
                registry,
                OpenAiChatProtocolAdapter.PROTOCOL_ID,
                "OpenAI Chat Completions",
                true,
                "/api/v1/compat/openai/chat/completions",
                Map.of(),
                "OpenAI /v1/chat/completions compatible SSE & JSON"));
        entries.add(protocolEntry(
                registry,
                AnthropicMessagesProtocolAdapter.PROTOCOL_ID,
                "Anthropic Messages",
                true,
                "/api/v1/compat/anthropic/messages",
                Map.of(),
                "Anthropic Messages API named-event SSE & JSON"));
        entries.add(protocolEntry(
                registry,
                GeminiProtocolAdapter.PROTOCOL_ID,
                "Google Gemini",
                true,
                "/api/v1/compat/gemini/generate",
                Map.of(),
                "Gemini generateContent / streamGenerateContent?alt=sse"));
        entries.add(protocolEntry(
                registry,
                AgUiProtocolAdapter.PROTOCOL_ID,
                "AG-UI 1.0",
                false,
                "/api/v1/compat/agui/run",
                Map.of(),
                "AG-UI 1.0 agent-user interaction event stream"));
        entries.add(protocolEntry(
                registry,
                AiSdkProtocolAdapter.PROTOCOL_ID,
                "Vercel AI SDK v1",
                true,
                "/api/v1/compat/aisdk/chat",
                java.util.Collections.unmodifiableMap(aiSdkHeaders),
                "Vercel AI SDK v5+/v6 useChat UI message stream"));
        return List.copyOf(entries);
    }

    /** Creates one protocol capability entry backed by the registered adapter metadata when present. */
    private static ProtocolCapabilityView protocolEntry(
            ProtocolAdapterRegistry registry,
            String id,
            String displayName,
            boolean defaultNonStreaming,
            String endpoint,
            Map<String, String> headers,
            String description) {
        ProtocolAdapter adapter = registry == null ? null : registry.find(id).orElse(null);
        boolean nonStreaming = adapter != null ? adapter.supportsNonStreaming() : defaultNonStreaming;
        String contentType = adapter != null
                ? adapter.contentType(true)
                : "text/event-stream; charset=utf-8";
        return new ProtocolCapabilityView(
                id,
                displayName,
                true,
                nonStreaming,
                endpoint,
                contentType,
                headers,
                description);
    }

    /** Maps one MCP server snapshot and catalog version. */
    static McpCapabilityView mcp(DemoRuntimeManager.McpServerSnapshot snapshot) {
        var status = snapshot.status();
        return new McpCapabilityView(
                status.serverId(),
                safeEndpoint(status.endpoint()),
                status.available(),
                status.toolCount(),
                snapshot.version(),
                safeError(status.errorMessage()));
    }

    /** Maps a complete skill document. */
    static SkillDetailResponse skillDetail(SkillDocument document) {
        SkillDescriptor descriptor = document.descriptor();
        return new SkillDetailResponse(
                descriptor.name(), descriptor.description(), descriptor.tags(), document.body());
    }

    /** Maps active model capabilities in deterministic order. */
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

    /** Maps built-in output contract registrations. */
    static List<OutputContractView> outputContracts(List<DemoOutputContracts.Registration> registrations) {
        return registrations.stream().map(registration -> new OutputContractView(
                registration.id(),
                registration.name(),
                registration.description(),
                registration.contract().strategy().name(),
                registration.contract().maxCorrectionAttempts(),
                toMap(registration.contract().schema()) == null
                        ? Map.of()
                        : toMap(registration.contract().schema())))
                .toList();
    }

    /** Maps an authoritative {@link StoredRun} into the frozen {@link RunSnapshotView}. */
    static RunSnapshotView runSnapshot(
            StoredRun stored,
            String streamEpoch,
            long lastCursor,
            SuspensionBatch suspension,
            List<StoredRun> children,
            List<DemoRuntimeManager.UnknownOutcomeDetail> unknownOutcomes,
            List<AuditMiddleware.LoopGuardNotice> loopGuardNotices,
            ContextUsageView contextUsage) {
        return runSnapshot(
                stored, streamEpoch, lastCursor, suspension, children, Map.of(),
                unknownOutcomes, loopGuardNotices, contextUsage);
    }

    /** Maps an authoritative {@link StoredRun} with optional plain-text child-run summaries. */
    static RunSnapshotView runSnapshot(
            StoredRun stored,
            String streamEpoch,
            long lastCursor,
            SuspensionBatch suspension,
            List<StoredRun> children,
            Map<String, String> childSummaries,
            List<DemoRuntimeManager.UnknownOutcomeDetail> unknownOutcomes,
            List<AuditMiddleware.LoopGuardNotice> loopGuardNotices,
            ContextUsageView contextUsage) {
        return runSnapshotWithProjections(
                stored, streamEpoch, lastCursor, suspension, children, Map.of(),
                childSummaries, unknownOutcomes, loopGuardNotices, contextUsage, null);
    }

    /** Maps an authoritative {@link StoredRun} with child projections and recorded output metadata. */
    static RunSnapshotView runSnapshotWithProjections(
            StoredRun stored,
            String streamEpoch,
            long lastCursor,
            SuspensionBatch suspension,
            List<StoredRun> children,
            Map<String, DemoRuntimeManager.ChildProjection> childProjections,
            Map<String, String> childSummaries,
            List<DemoRuntimeManager.UnknownOutcomeDetail> unknownOutcomes,
            List<AuditMiddleware.LoopGuardNotice> loopGuardNotices,
            ContextUsageView contextUsage,
            DemoRuntimeManager.StructuredOutputMeta outputMeta) {
        return runSnapshotWithProjections(
                stored, streamEpoch, lastCursor, suspension, children, childProjections,
                childSummaries, unknownOutcomes, loopGuardNotices, List.of(), List.of(),
                contextUsage, outputMeta);
    }

    /** Maps an authoritative {@link StoredRun} including guardrail and forwarded sub-run events. */
    static RunSnapshotView runSnapshotWithProjections(
            StoredRun stored,
            String streamEpoch,
            long lastCursor,
            SuspensionBatch suspension,
            List<StoredRun> children,
            Map<String, DemoRuntimeManager.ChildProjection> childProjections,
            Map<String, String> childSummaries,
            List<DemoRuntimeManager.UnknownOutcomeDetail> unknownOutcomes,
            List<AuditMiddleware.LoopGuardNotice> loopGuardNotices,
            List<AuditMiddleware.GuardrailNotice> guardrailNotices,
            List<AuditMiddleware.SubRunLiveEvent> forwardedSubRunEvents,
            ContextUsageView contextUsage,
            DemoRuntimeManager.StructuredOutputMeta outputMeta) {
        RunBudgetView budget = runBudget(stored.profile().budget(), stored.accounting());
        SuspensionBatchView suspensionView = suspensionBatch(suspension);
        Map<String, DemoRuntimeManager.ChildProjection> projections =
                childProjections == null ? Map.of() : childProjections;
        Map<String, String> summaries = childSummaries == null ? Map.of() : childSummaries;
        List<ChildRunView> childViews = children == null
                ? List.of()
                : children.stream()
                        .map(child -> {
                            DemoRuntimeManager.ChildProjection projection = projections.get(child.runId());
                            if (projection != null) {
                                return childRun(child, projection.title(), projection.summary());
                            }
                            return childRun(child, null, summaries.get(child.runId()));
                        })
                        .toList();
        List<UnknownOutcomeView> outcomeViews = unknownOutcomes == null
                ? List.of()
                : unknownOutcomes.stream().map(DemoViewMapper::unknownOutcome).toList();
        StructuredOutputView outputView = outputMeta == null
                ? structuredOutput(stored)
                : structuredOutput(stored, outputMeta.strategyUsed(), outputMeta.correctionAttempts());
        List<LoopGuardNoticeView> notices = loopGuardNotices == null
                ? List.of()
                : loopGuardNotices.stream()
                        .map(item -> new LoopGuardNoticeView(
                                item.turnIndex(), item.kind(), item.reason(), item.action(), item.at()))
                        .toList();
        List<GuardrailNoticeView> guardrailViews = guardrailNotices == null
                ? List.of()
                : guardrailNotices.stream()
                        .map(item -> new GuardrailNoticeView(
                                item.stage(), item.guardrailName(), item.action(),
                                item.reason(), item.excerpt(), item.at()))
                        .toList();
        List<SubRunLiveEventView> subRunEventViews = forwardedSubRunEvents == null
                ? List.of()
                : forwardedSubRunEvents.stream()
                        .map(item -> new SubRunLiveEventView(
                                item.childSessionId(), item.childRunId(),
                                item.eventType(), item.summary(), item.at()))
                        .toList();
        int turnCount = stored.accounting().turnCount();
        return new RunSnapshotView(
                stored.sessionId(),
                stored.runId(),
                DemoRunStateProjector.effectiveRunState(stored),
                stored.phase().name(),
                stored.revision(),
                stored.profile().profileId(),
                stored.profile().defaultModel().model(),
                streamEpoch,
                lastCursor,
                turnCount,
                turnCount,
                stored.createdAt(),
                stored.updatedAt(),
                stored.completedAt(),
                stored.errorCode(),
                stored.errorMessage(),
                budget,
                contextUsage,
                suspensionView,
                childViews,
                outcomeViews,
                outputView,
                notices,
                guardrailViews,
                subRunEventViews);
    }

    /** Maps a {@link ToolOutputSlice} into the frozen REST {@link ToolOutputSliceView}. */
    static ToolOutputSliceView toolOutputSlice(ToolOutputSlice slice) {
        return new ToolOutputSliceView(
                slice.outputId(),
                slice.content(),
                slice.startLine(),
                slice.endLine(),
                slice.totalLines(),
                slice.totalBytes(),
                slice.truncated(),
                slice.matchCount());
    }

    /** Maps run budget ceilings and actual accounting into {@link RunBudgetView}. */
    static RunBudgetView runBudget(RunBudget budget, RunAccounting accounting) {
        Usage consumed = accounting.consumedUsage();
        MoneyAmount estimated = accounting.estimatedCost();
        boolean exhausted = false;
        if (budget != null) {
            if (budget.maxModelCalls() != null && accounting.modelCalls() >= budget.maxModelCalls()) {
                exhausted = true;
            }
            if (budget.maxToolCalls() != null && accounting.toolCalls() >= budget.maxToolCalls()) {
                exhausted = true;
            }
            if (budget.maxTotalTokens() != null && consumed.totalTokens() >= budget.maxTotalTokens()) {
                exhausted = true;
            }
            if (budget.maxActiveDuration() != null
                    && accounting.activeDuration().compareTo(budget.maxActiveDuration()) >= 0) {
                exhausted = true;
            }
            if (budget.maxCost() != null && estimated != null
                    && estimated.currency().equals(budget.maxCost().currency())
                    && estimated.amount().compareTo(budget.maxCost().amount()) >= 0) {
                exhausted = true;
            }
        }
        return new RunBudgetView(
                budget == null ? null : budget.maxModelCalls(),
                budget == null ? null : budget.maxToolCalls(),
                budget == null ? null : budget.maxTotalTokens(),
                budget == null || budget.maxActiveDuration() == null
                        ? null
                        : budget.maxActiveDuration().toSeconds(),
                budget == null || budget.maxCost() == null
                        ? null
                        : budget.maxCost().amount().toPlainString(),
                budget == null || budget.maxCost() == null ? null : budget.maxCost().currency(),
                accounting.modelCalls(),
                accounting.toolCalls(),
                consumed.inputTokens(),
                consumed.outputTokens(),
                consumed.totalTokens(),
                accounting.activeDuration().toMillis(),
                estimated == null ? null : estimated.amount().toPlainString(),
                estimated == null ? null : estimated.currency(),
                accounting.unknownUsagePresent(),
                exhausted);
    }

    /** Maps a unified {@link SuspensionBatch} into {@link SuspensionBatchView}. */
    static SuspensionBatchView suspensionBatch(SuspensionBatch batch) {
        if (batch == null) {
            return null;
        }
        return new SuspensionBatchView(
                batch.batchId(),
                batch.run().runId(),
                batch.revision(),
                batch.state().name(),
                batch.createdAt(),
                batch.readyAt(),
                Instant.now(),
                batch.items().stream().map(DemoViewMapper::suspensionItem).toList());
    }

    /** Maps one {@link SuspensionItem}; converts {@code USER_INPUT} to wire string {@code INPUT}. */
    private static SuspensionItemView suspensionItem(SuspensionItem item) {
        String kind = item.kind() == SuspensionKind.USER_INPUT ? "INPUT" : item.kind().name();
        ApprovalPayloadView approval = null;
        InputPayloadView input = null;
        ChildWaitPayloadView childWait = null;
        ExternalCallPayloadView externalCall = null;
        if (item.request() instanceof ApprovalRequest req) {
            Map<String, Object> summary = sanitizeMap(toMap(req.argumentSummary()));
            approval = new ApprovalPayloadView(
                    req.toolCallId(),
                    req.toolName(),
                    summary == null ? Map.of() : summary,
                    req.reason());
        } else if (item.request() instanceof InputRequest req) {
            Map<String, Object> schema = toMap(req.schema());
            input = new InputPayloadView(
                    req.title(),
                    req.description(),
                    schema == null ? Map.of() : schema);
        } else if (item.request() instanceof ChildWaitRequest req) {
            long timeoutSeconds = 30L;
            if (req.waitUntil() != null) {
                timeoutSeconds = Math.max(0L, Duration.between(Instant.now(), req.waitUntil()).toSeconds());
            }
            childWait = new ChildWaitPayloadView(
                    req.childRuns().stream().map(RunKey::runId).toList(),
                    req.requireAll(),
                    timeoutSeconds);
        } else if (item.request() instanceof ExternalCallRequest req) {
            Map<String, Object> args = sanitizeMap(toMap(req.arguments()));
            externalCall = new ExternalCallPayloadView(
                    req.toolCallId(),
                    req.toolName(),
                    args == null ? Map.of() : args,
                    "EXTERNAL");
        }
        return new SuspensionItemView(
                item.itemId(),
                item.ordinal(),
                item.intentId(),
                kind,
                item.state().name(),
                item.expiresAt(),
                item.actor(),
                item.decidedAt(),
                approval,
                input,
                childWait,
                suspensionAnswerMap(item.answer()),
                externalCall);
    }

    /** Maps a typed {@link SuspensionAnswer} to a flat JSON-friendly map. */
    private static Map<String, Object> suspensionAnswerMap(SuspensionAnswer answer) {
        if (answer == null) {
            return null;
        }
        if (answer instanceof ApprovalAnswer approval) {
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("approved", approval.approved());
            map.put("reason", approval.reason());
            return map;
        }
        if (answer instanceof InputSubmission input) {
            return toMap(input.values());
        }
        if (answer instanceof ChildWaitResult wait) {
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("timedOut", wait.timedOut());
            map.put("outcomes", wait.outcomes().stream().map(DemoViewMapper::childOutcome).toList());
            return map;
        }
        if (answer instanceof ExternalCallAnswer external) {
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("isError", external.result().isError());
            StringBuilder text = new StringBuilder();
            for (var block : external.result().content()) {
                if (block instanceof io.github.kongweiguang.ja.ai.model.TextContent tc) {
                    if (!text.isEmpty()) {
                        text.append('\n');
                    }
                    text.append(tc.text());
                }
            }
            map.put("content", text.toString());
            if (external.result().details() != null) {
                map.put("details", toMap(external.result().details()));
            }
            return map;
        }
        return null;
    }

    /** Maps one {@link StoredRun} child row into {@link ChildRunView}. */
    static ChildRunView childRun(StoredRun child) {
        return childRun(child, null);
    }

    /**
     * Maps one {@link StoredRun} child row into {@link ChildRunView}, serializing structured JSON
     * via {@link JsonCodec} and falling back to {@code fallbackSummary} for plain-text subtasks.
     */
    static ChildRunView childRun(StoredRun child, String fallbackSummary) {
        return childRun(child, null, fallbackSummary);
    }

    /**
     * Maps one {@link StoredRun} child row with an explicit task-derived or profile display title.
     */
    static ChildRunView childRun(StoredRun child, String title, String fallbackSummary) {
        String summary;
        if (child.terminalResultJson() != null && !child.terminalResultJson().fields().isEmpty()) {
            summary = clip(JSON_CODEC.toJson(child.terminalResultJson()), 2_000);
        } else if (fallbackSummary != null && !fallbackSummary.isBlank()) {
            summary = clip(fallbackSummary, 2_000);
        } else {
            summary = null;
        }
        String resolvedTitle = title != null && !title.isBlank()
                ? title.strip()
                : defaultProfileDisplayName(child.profile().profileId());
        long durationMillis = child.accounting().activeDuration().toMillis();
        return new ChildRunView(
                child.sessionId(),
                child.runId(),
                child.parentSessionId(),
                child.parentRunId(),
                child.profile().profileId(),
                resolvedTitle,
                DemoRunStateProjector.effectiveRunState(child),
                summary,
                child.errorMessage(),
                durationMillis,
                child.createdAt());
    }

    /** Resolves a human-friendly fallback title when a child task summary is not available. */
    private static String defaultProfileDisplayName(String profileId) {
        if (profileId == null || profileId.isBlank()) {
            return "子任务";
        }
        return switch (profileId) {
            case DemoRuntimeManager.RISK_REVIEWER_PROFILE_ID -> "风险审核员";
            case DemoRuntimeManager.ORDER_ASSISTANT_PROFILE_ID -> "订单助手";
            case DemoRuntimeManager.GENERAL_ASSISTANT_PROFILE_ID -> "通用助手";
            default -> profileId;
        };
    }

    /** Maps one {@link ChildOutcomeSummary} into {@link ChildOutcomeView}. */
    static ChildOutcomeView childOutcome(ChildOutcomeSummary summary) {
        return new ChildOutcomeView(
                summary.childKey().runId(),
                summary.state().name(),
                summary.summaryText(),
                summary.errorMessage());
    }

    /** Maps one {@code OUTCOME_UNKNOWN} tool intent paired with its real ledger voucher. */
    static UnknownOutcomeView unknownOutcome(DemoRuntimeManager.UnknownOutcomeDetail detail) {
        ToolIntent intent = detail.intent();
        DemoRefundLedger.RefundRecord ledger = detail.ledgerRecord();
        LedgerRecordView ledgerView = ledger == null ? null : new LedgerRecordView(
                ledger.refundId(),
                ledger.orderId(),
                ledger.amount().toPlainString(),
                ledger.reason(),
                ledger.executionKey(),
                ledger.timestamp());
        Map<String, Object> args = sanitizeMap(toMap(intent.arguments()));
        return new UnknownOutcomeView(
                intent.intentId(),
                intent.batchId(),
                intent.callIndex(),
                intent.toolCallId(),
                intent.toolName(),
                intent.executionKey(),
                intent.state().name(),
                detail.revision(),
                intent.attempt(),
                args == null ? Map.of() : args,
                ledgerView,
                detail.reconciliationHint());
    }

    /** Extracts a {@link StructuredOutputView} using registered contract metadata as fallback. */
    static StructuredOutputView structuredOutput(StoredRun stored) {
        if (stored == null || stored.terminalResultJson() == null) {
            return null;
        }
        DemoOutputContracts.Registration registration =
                DemoOutputContracts.find(stored.outputContractId()).orElse(null);
        String strategy = registration == null ? "AUTO" : registration.contract().strategy().name();
        return structuredOutput(stored, strategy, 0);
    }

    /** Extracts a {@link StructuredOutputView} enriched with actual effective strategy and attempts. */
    static StructuredOutputView structuredOutput(
            StoredRun stored, String strategyUsed, int correctionAttempts) {
        if (stored == null || stored.terminalResultJson() == null) {
            return null;
        }
        String contractId = stored.outputContractId();
        DemoOutputContracts.Registration registration = DemoOutputContracts.find(contractId).orElse(null);
        String contractName = registration == null ? contractId : registration.name();
        Map<String, Object> schema = registration == null ? null : toMap(registration.contract().schema());
        String strategy = strategyUsed != null && !strategyUsed.isBlank()
                ? strategyUsed
                : registration == null ? "AUTO" : registration.contract().strategy().name();
        Map<String, Object> value = toMap(stored.terminalResultJson());
        String rawJson;
        try {
            rawJson = VALUE_MAPPER.writeValueAsString(value);
        } catch (Exception ignored) {
            rawJson = JSON_CODEC.toJson(stored.terminalResultJson());
        }
        return new StructuredOutputView(
                stored.runId(),
                contractId,
                contractName,
                strategy,
                Math.max(0, correctionAttempts),
                stored.errorCode() == null,
                value,
                schema,
                rawJson,
                List.of(),
                stored.finalEntryId());
    }

    /** Maps redacted runtime description and local validation issues into {@link RuntimeDiagnosticsView}. */
    static RuntimeDiagnosticsView diagnostics(DemoRuntimeManager.RuntimeDiagnostics diagnostics) {
        RuntimeDescription desc = diagnostics.description();
        ValidationReport report = diagnostics.validation();
        return new RuntimeDiagnosticsView(
                desc.version(),
                desc.instanceId(),
                diagnostics.storeMode(),
                desc.storeCapabilities().stream().sorted().toList(),
                desc.activeSessions(),
                desc.activeRuns(),
                new ArrayList<>(desc.profiles()),
                new ArrayList<>(desc.tools()),
                new ArrayList<>(desc.extensions()),
                report.issues().stream().map(DemoViewMapper::validationIssue).collect(Collectors.toList()));
    }

    /** Converts one {@link ValidationIssue} into a JSON-friendly map. */
    private static Map<String, Object> validationIssue(ValidationIssue issue) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("severity", issue.severity().name());
        map.put("code", issue.code());
        map.put("field", issue.field());
        map.put("message", issue.message());
        map.put("suggestion", issue.suggestion());
        return map;
    }

    /** States representing an active execution stream safe to auto-subscribe without operator action. */
    private static final Set<String> SUBSCRIBABLE_RUN_STATES = Set.of(
            "ACCEPTED", "RUNNING", "RESUME_REQUESTED", "CANCEL_REQUESTED");

    /** Returns true when a run state may be auto-subscribed by SSE clients. */
    static boolean isSubscribableRunState(String runState) {
        return runState != null
                && SUBSCRIBABLE_RUN_STATES.contains(runState.trim().toUpperCase(Locale.ROOT));
    }

    /**
     * Projects {@code activeRunId} and {@code suspendedRunId} consistently so {@code SUSPENDED}
     * and {@code OUTCOME_UNKNOWN} runs never expose a subscribable {@code activeRunId}.
     */
    static String[] projectRunSlots(SessionSnapshot snapshot, StoredRun latestRun) {
        String runState = latestRun == null
                ? "IDLE"
                : DemoRunStateProjector.effectiveRunState(latestRun);
        if (latestRun != null
                && (RunState.SUSPENDED.name().equals(runState)
                        || RunState.OUTCOME_UNKNOWN.name().equals(runState))) {
            return new String[] {null, latestRun.runId()};
        }
        String snapshotActiveRunId = snapshot.activeRunId();
        if (snapshotActiveRunId != null
                && latestRun != null
                && snapshotActiveRunId.equals(latestRun.runId())
                && !isSubscribableRunState(runState)) {
            return new String[] {null, null};
        }
        return new String[] {snapshotActiveRunId, null};
    }

    /** Maps one session summary with authoritative run and open-suspension counts. */
    static SessionSummary summary(
            SessionReadView readView,
            StoredRun latestRun,
            int pendingSuspensionCount) {
        SessionSnapshot snapshot = readView.session();
        int messageCount = (int) readView.activeEntries().stream()
                .filter(entry -> entry.type() == EntryType.MESSAGE)
                .count();
        String[] slots = projectRunSlots(snapshot, latestRun);
        String activeRunId = slots[0];
        String suspendedRunId = slots[1];
        String runState = latestRun == null
                ? "IDLE"
                : DemoRunStateProjector.effectiveRunState(latestRun);
        return new SessionSummary(
                snapshot.sessionId(),
                snapshot.title(),
                snapshot.version(),
                snapshot.tipEntryId(),
                messageCount,
                activeRunId,
                suspendedRunId,
                runState,
                pendingSuspensionCount,
                snapshot.createdAt(),
                snapshot.updatedAt());
    }

    /** Maps one session detail view from the complete tree and authoritative durable run projections. */
    static SessionDetail detail(
            AgentSession session,
            StoredRun latestRun,
            SuspensionBatch suspension,
            List<StoredRun> children,
            Map<String, StructuredOutputView> structuredOutputs,
            String streamEpoch,
            boolean hasRuns) {
        return detail(
                session, latestRun, suspension, children, Map.of(), structuredOutputs,
                streamEpoch, latestRun == null ? null : latestRun.runId(), hasRuns);
    }

    /** Maps one session detail view including plain-text child summaries and parent eligibility. */
    static SessionDetail detail(
            AgentSession session,
            StoredRun latestRun,
            SuspensionBatch suspension,
            List<StoredRun> children,
            Map<String, String> childSummaries,
            Map<String, StructuredOutputView> structuredOutputs,
            String streamEpoch,
            String eligibleParentRunId,
            boolean hasRuns) {
        return detailWithProjections(
                session, latestRun, suspension, children, Map.of(), childSummaries,
                structuredOutputs, streamEpoch, eligibleParentRunId, hasRuns, null, null);
    }

    /** Maps one session detail view with child projections and unified delegation metadata. */
    static SessionDetail detailWithProjections(
            AgentSession session,
            StoredRun latestRun,
            SuspensionBatch suspension,
            List<StoredRun> children,
            Map<String, DemoRuntimeManager.ChildProjection> childProjections,
            Map<String, String> childSummaries,
            Map<String, StructuredOutputView> structuredOutputs,
            String streamEpoch,
            String eligibleParentRunId,
            boolean hasRuns,
            String defaultChildProfileId,
            String childDelegationDisabledReason) {
        SessionTree tree = session.readTree();
        SessionSnapshot snapshot = tree.snapshot();
        String[] slots = projectRunSlots(snapshot, latestRun);
        String activeRunId = slots[0];
        String suspendedRunId = slots[1];
        String runState = latestRun == null
                ? "IDLE"
                : DemoRunStateProjector.effectiveRunState(latestRun);
        Map<String, StructuredOutputView> outputs = structuredOutputs == null ? Map.of() : structuredOutputs;
        Map<String, DemoRuntimeManager.ChildProjection> projections =
                childProjections == null ? Map.of() : childProjections;
        Map<String, String> summaries = childSummaries == null ? Map.of() : childSummaries;
        return new SessionDetail(
                snapshot.sessionId(),
                snapshot.title(),
                snapshot.version(),
                snapshot.tipEntryId(),
                activeRunId,
                suspendedRunId,
                runState,
                suspensionBatch(suspension),
                tree.activePath().stream()
                        .map(entry -> message(entry, snapshot.sessionId(), outputs))
                        .toList(),
                children == null
                        ? List.of()
                        : children.stream()
                                .map(child -> {
                                    DemoRuntimeManager.ChildProjection projection = projections.get(child.runId());
                                    if (projection != null) {
                                        return childRun(child, projection.title(), projection.summary());
                                    }
                                    return childRun(child, null, summaries.get(child.runId()));
                                })
                                .toList(),
                streamEpoch,
                latestRun == null ? null : latestRun.runId(),
                eligibleParentRunId,
                hasRuns,
                defaultChildProfileId,
                childDelegationDisabledReason);
    }

    /** Maps the complete session tree including inactive branches. */
    static TreeResponse tree(AgentSession session) {
        SessionTree tree = session.readTree();
        String sessionId = tree.snapshot().sessionId();
        Set<String> active = tree.activePath().stream()
                .map(SessionEntry::id)
                .collect(Collectors.toCollection(HashSet::new));
        List<TreeNode> nodes = tree.allEntries().stream()
                .map(entry -> node(entry, active.contains(entry.id()), sessionId))
                .toList();
        return new TreeResponse(sessionId, tree.snapshot().tipEntryId(), nodes);
    }

    /** Maps a compaction outcome from Ja 1.0 {@link CompactionOutcome} with explicit four-state status. */
    static CompactResponse compactionOutcome(CompactionOutcome outcome, String trigger) {
        if (outcome.isApplied()) {
            CompactionPayload payload = outcome.payload();
            CompactionDetails details = payload.details();
            long saved = Math.max(0L, payload.tokensBefore() - payload.tokensAfter());
            return new CompactResponse(
                    true,
                    CompactionStatus.APPLIED.name(),
                    payload.summary(),
                    payload.tokensBefore(),
                    payload.tokensAfter(),
                    null,
                    payload.firstKeptEntryId(),
                    CompactionStatus.APPLIED.name(),
                    null,
                    trigger,
                    details == null ? null : details.strategy(),
                    details == null ? null : details.splitTurn(),
                    details == null ? null : details.removedMessages(),
                    details == null ? null : details.retainedMessages(),
                    saved,
                    outcome.duration().toMillis());
        }
        CompactionStatus status = outcome.status();
        String statusName = status.name();
        String reason = outcome.reason() == null ? statusName : outcome.reason();
        String skipReason = status == CompactionStatus.SKIPPED ? outcome.reason() : null;
        return new CompactResponse(
                false,
                statusName,
                "",
                0L,
                0L,
                null,
                null,
                reason,
                skipReason,
                trigger,
                null,
                null,
                null,
                null,
                0L,
                outcome.duration().toMillis());
    }

    /** Maps a {@link ContextUsage} snapshot into {@link ContextUsageView}. */
    static ContextUsageView contextUsage(
            ContextUsage usage,
            RuntimeConfig config,
            int activeMessageCount,
            int compactedMessageCount) {
        if (usage == null) {
            return null;
        }
        return new ContextUsageView(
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
                activeMessageCount,
                compactedMessageCount);
    }

    /** Maps one tree node with a bounded preview. */
    private static TreeNode node(SessionEntry entry, boolean onActivePath, String sessionId) {
        MessageView message = message(entry, sessionId, Map.of());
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

    /** Maps one entry without materializing attachment payloads. */
    static MessageView message(
            SessionEntry entry,
            String sessionId,
            Map<String, StructuredOutputView> structuredOutputs) {
        if (entry.type() == EntryType.COMPACTION) {
            CompactionPayload payload = CompactionPayload.fromJson(entry.payload());
            CompactionDetails details = payload.details();
            CompactionView compactionView = new CompactionView(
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
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "compaction", null, null,
                    List.of(), List.of(), null, null, false, 0L, compactionView, null,
                    entry.createdAt());
        }
        if (entry.type() != EntryType.MESSAGE || !(entry.payload() instanceof JsonObject payload)) {
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "system", null, null,
                    List.of(), List.of(), null, null, false, 0L, null, null, entry.createdAt());
        }
        String messageType = textField(payload.get("type"));
        List<AttachmentMetaView> attachments = attachmentViews(entry, sessionId);
        if ("user".equals(messageType)) {
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "user",
                    textFromContent(payload), null, List.of(), attachments, null, null, false, 0L,
                    null, null, entry.createdAt());
        }
        if ("assistant".equals(messageType)) {
            boolean isError = textField(payload.get("errorMessage")) != null;
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "assistant",
                    textFromContent(payload), thinkingFromContent(payload), toolCalls(payload),
                    attachments, null, null, isError,
                    durationMillis(textField(payload.get("duration"))), null,
                    structuredOutputs == null ? null : structuredOutputs.get(entry.id()),
                    entry.createdAt());
        }
        if ("tool-result".equals(messageType)) {
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "tool",
                    textFromContent(payload), null, List.of(), attachments,
                    textField(payload.get("toolCallId")),
                    textField(payload.get("toolName")),
                    booleanField(payload.get("isError")),
                    durationMillis(textField(payload.get("duration"))),
                    null, null, entry.createdAt());
        }
        if ("system".equals(messageType)) {
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "system",
                    textField(payload.get("content")), null, List.of(), attachments, null, null,
                    false, 0L, null, null, entry.createdAt());
        }
        return new MessageView(
                entry.id(), entry.parentId(), entry.type().name(), "system",
                textFromContent(payload), null, List.of(), attachments, null, null,
                false, 0L, null, null, entry.createdAt());
    }

    /** Maps one tool definition, execution flags, deferred discovery state, and sorted tags. */
    private static ToolCapability tool(AgentTool tool) {
        List<String> sortedTags = tool.flags().tags().stream().sorted().toList();
        return new ToolCapability(
                tool.definition().name(),
                tool.definition().description(),
                tool.flags().readOnly(),
                tool.flags().concurrencySafe(),
                tool.flags().requiresApproval(),
                tool.flags().deferred(),
                sortedTags,
                JsonViews.toJava(tool.definition().parameters()));
    }

    /** Maps one skill descriptor. */
    private static SkillCapability skill(SkillDescriptor descriptor) {
        return new SkillCapability(
                descriptor.name(), descriptor.description(), descriptor.sourceId(), descriptor.tags());
    }

    /** Extracts durable attachment references without materializing payloads. */
    private static List<AttachmentMetaView> attachmentViews(SessionEntry entry, String sessionId) {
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

    /** Removes URL credentials, query strings, and fragments from optional MCP endpoints. */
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

    /** Redacts and bounds optional error diagnostics. */
    private static String safeError(String value) {
        if (value == null || value.isBlank()) {
            return value;
        }
        return SafeText.clean(value, 300);
    }

    private static String textField(JsonValue value) {
        return value instanceof JsonString string ? string.value() : null;
    }

    private static boolean booleanField(JsonValue value) {
        return value instanceof JsonBoolean bool && bool.value();
    }

    private static List<JsonValue> contentBlocks(JsonObject payload) {
        return payload.get("content") instanceof JsonArray array ? array.values() : List.of();
    }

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
                            : sanitizeValue(toPlainStringValue(JsonViews.toJava(arguments)))));
        }
        return calls;
    }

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

    /** Converts a domain JSON value or Java map into a string-keyed map with plain decimals. */
    private static Map<String, Object> toMap(Object value) {
        if (value == null) {
            return null;
        }
        Object converted = value instanceof JsonValue jsonValue ? JsonViews.toJava(jsonValue) : value;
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

    /** Recursively redacts sensitive keys and embedded credential patterns inside projected maps. */
    private static Map<String, Object> sanitizeMap(Map<String, Object> map) {
        if (map == null) {
            return null;
        }
        Map<String, Object> sanitized = new LinkedHashMap<>(map.size());
        map.forEach((key, item) -> {
            if (SensitiveDataSanitizer.isSensitiveKeyName(key)) {
                sanitized.put(key, DefaultApprovalArgumentProjector.REDACTED);
            } else {
                sanitized.put(key, sanitizeValue(item));
            }
        });
        return sanitized;
    }

    /** Recursively redacts credential-bearing keys and values inside arbitrary projected payloads. */
    private static Object sanitizeValue(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof String text) {
            return SensitiveDataSanitizer.sanitize(text);
        }
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> sanitized = new LinkedHashMap<>(map.size());
            map.forEach((key, item) -> {
                String name = String.valueOf(key);
                if (SensitiveDataSanitizer.isSensitiveKeyName(name)) {
                    sanitized.put(name, DefaultApprovalArgumentProjector.REDACTED);
                } else {
                    sanitized.put(name, sanitizeValue(item));
                }
            });
            return sanitized;
        }
        if (value instanceof List<?> list) {
            List<Object> sanitized = new ArrayList<>(list.size());
            for (Object item : list) {
                sanitized.add(sanitizeValue(item));
            }
            return sanitized;
        }
        return value;
    }

    /** Converts {@link BigDecimal} values recursively to plain strings to avoid JS precision loss. */
    private static Object toPlainStringValue(Object value) {
        if (value instanceof BigDecimal decimal) {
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

    private static String encodePath(String value) {
        if (value == null) {
            return "";
        }
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String clip(String value, int maximum) {
        if (value == null) {
            return "";
        }
        if (value.codePointCount(0, value.length()) <= maximum) {
            return value;
        }
        return value.substring(0, value.offsetByCodePoints(0, maximum)) + "…";
    }
}
