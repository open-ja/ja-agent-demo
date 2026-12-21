/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.ai.domain.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.domain.model.ContentBlock;
import io.github.kongweiguang.ja.ai.domain.model.Message;
import io.github.kongweiguang.ja.ai.domain.model.SystemMessage;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.model.ToolCall;
import io.github.kongweiguang.ja.ai.domain.model.ToolResultMessage;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.session.CompactionPayload;
import io.github.kongweiguang.ja.agent.domain.session.EntryType;
import io.github.kongweiguang.ja.agent.domain.session.MessageCodec;
import io.github.kongweiguang.ja.agent.domain.session.SessionEntry;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.SessionTree;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.demo.application.DemoCredentialResolver;
import io.github.kongweiguang.ja.demo.application.RuntimeConfig;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CapabilitiesResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactionView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CompactResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.McpCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.MessageView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionDetail;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SessionSummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillDetailResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCallView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ToolCapability;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeNode;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.TreeResponse;
import io.github.kongweiguang.ja.mcp.domain.McpServerStatus;
import io.github.kongweiguang.ja.skills.domain.SkillDescriptor;
import io.github.kongweiguang.ja.skills.domain.SkillDocument;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Pure domain-to-transport projection keeping controllers thin and persistence details out of JSON.
 *
 * @author kongweiguang
 */
final class DemoViewMapper {
    /** Prevents instantiation of this mapper holder. */
    private DemoViewMapper() {
    }

    /** Maps non-secret runtime settings and the separately computed credential status. */
    static ConfigResponse config(
            RuntimeConfig config, DemoCredentialResolver.CredentialStatus credentialStatus) {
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
                config.maxTurns());
    }

    /** Maps tool schemas, skill descriptors, and optional MCP health into the capability directory. */
    static CapabilitiesResponse capabilities(
            List<AgentTool> tools, List<SkillDescriptor> skills, List<McpServerStatus> mcpServers) {
        return new CapabilitiesResponse(
                tools.stream().map(DemoViewMapper::tool).toList(),
                skills.stream().map(DemoViewMapper::skill).toList(),
                mcpServers.stream().map(DemoViewMapper::mcp).toList());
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

    /** Maps a fresh session header and active-path message count. */
    static SessionSummary summary(AgentSession session, String activeRunId) {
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
                snapshot.createdAt(),
                snapshot.updatedAt());
    }

    /** Maps only the active root-to-tip path for the conversation view. */
    static SessionDetail detail(AgentSession session, String activeRunId) {
        SessionTree tree = session.tree();
        SessionSnapshot snapshot = tree.snapshot();
        return new SessionDetail(
                snapshot.sessionId(),
                snapshot.title(),
                snapshot.version(),
                snapshot.tipEntryId(),
                activeRunId,
                tree.activePath().stream().map(DemoViewMapper::message).toList());
    }

    /** Maps every appended node and marks exactly the current active path. */
    static TreeResponse tree(AgentSession session) {
        SessionTree tree = session.tree();
        Set<String> active = tree.activePath().stream()
                .map(SessionEntry::id)
                .collect(Collectors.toCollection(HashSet::new));
        List<TreeNode> nodes = tree.allEntries().stream()
                .map(entry -> node(entry, active.contains(entry.id())))
                .toList();
        return new TreeResponse(tree.snapshot().sessionId(), tree.snapshot().tipEntryId(), nodes);
    }

    /** Maps one tree node with a bounded preview and stable revision metadata. */
    private static TreeNode node(SessionEntry entry, boolean onActivePath) {
        MessageView message = message(entry);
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

    /** Maps all message union members and the compaction union member to one safe view. */
    private static MessageView message(SessionEntry entry) {
        if (entry.type() == EntryType.COMPACTION) {
            CompactionPayload payload = CompactionPayload.fromJson(entry.payload());
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "compaction", null, null,
                    List.of(), null, null, false, 0L, compaction(payload), entry.createdAt());
        }
        if (entry.type() != EntryType.MESSAGE) {
            return new MessageView(
                    entry.id(), entry.parentId(), entry.type().name(), "system", null, null,
                    List.of(), null, null, false, 0L, null, entry.createdAt());
        }
        Message message = MessageCodec.fromJson(entry.payload());
        if (message instanceof UserMessage user) {
            return base(entry, "user", textOf(user.content()), null, List.of(), null, null,
                    false, 0L, null);
        }
        if (message instanceof AssistantMessage assistant) {
            List<ToolCallView> calls = assistant.toolCalls().stream()
                    .map(DemoViewMapper::toolCall)
                    .toList();
            return base(entry, "assistant", assistant.text(), assistant.thinking(), calls,
                    null, null, assistant.errorMessage() != null, assistant.duration().toMillis(), null);
        }
        if (message instanceof ToolResultMessage result) {
            return base(entry, "tool", textOf(result.content()), null, List.of(),
                    result.toolCallId(), result.toolName(), result.isError(), result.duration().toMillis(), null);
        }
        if (message instanceof SystemMessage system) {
            return base(entry, "system", system.content(), null, List.of(), null, null,
                    false, 0L, null);
        }
        throw new IllegalArgumentException("Unsupported persisted message type");
    }

    /** Creates a complete message view with nulls for fields not applicable to the variant. */
    private static MessageView base(
            SessionEntry entry,
            String role,
            String text,
            String thinking,
            List<ToolCallView> calls,
            String toolCallId,
            String toolName,
            boolean isError,
            long durationMillis,
            CompactionView compaction) {
        return new MessageView(
                entry.id(), entry.parentId(), entry.type().name(), role, text, thinking, calls,
                toolCallId, toolName, isError, durationMillis, compaction, entry.createdAt());
    }

    /** Maps a tool call while recursively converting its arguments to plain JSON values. */
    private static ToolCallView toolCall(ToolCall call) {
        return new ToolCallView(call.id(), call.name(), JsonViews.toJava(call.arguments()));
    }

    /** Maps the compaction payload to its frozen transport shape. */
    private static CompactionView compaction(CompactionPayload payload) {
        return new CompactionView(
                payload.summary(), payload.firstKeptEntryId(), payload.tokensBefore(), payload.tokensAfter());
    }

    /** Maps an optional manual compaction result, using zero accounting when no boundary was needed. */
    static CompactResponse compactionResult(Optional<CompactionPayload> payload) {
        return payload.map(value -> new CompactResponse(
                        true, value.summary(), value.tokensBefore(), value.tokensAfter()))
                .orElseGet(() -> new CompactResponse(false, "", 0L, 0L));
    }

    /** Concatenates visible text blocks and ignores images and opaque signatures. */
    private static String textOf(List<ContentBlock> content) {
        return content.stream()
                .filter(TextContent.class::isInstance)
                .map(TextContent.class::cast)
                .map(TextContent::text)
                .collect(Collectors.joining());
    }

    /** Clips previews by Unicode code point rather than splitting surrogate pairs. */
    private static String clip(String value, int maximum) {
        if (value.codePointCount(0, value.length()) <= maximum) {
            return value;
        }
        return value.substring(0, value.offsetByCodePoints(0, maximum)) + "…";
    }
}
