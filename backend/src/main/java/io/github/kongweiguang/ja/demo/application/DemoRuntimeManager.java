/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static io.github.kongweiguang.ja.demo.application.DemoInput.normalizeOperationKey;
import static io.github.kongweiguang.ja.demo.application.DemoInput.requireId;
import static io.github.kongweiguang.ja.demo.application.DemoInput.requireText;
import static io.github.kongweiguang.ja.demo.application.DemoRunStateProjector.effectiveRunState;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.agent.AgentRuntime;
import io.github.kongweiguang.ja.agent.AgentSession;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.context.CompactionOutcome;
import io.github.kongweiguang.ja.agent.context.CompactionRequest;
import io.github.kongweiguang.ja.agent.context.ContextBudget;
import io.github.kongweiguang.ja.agent.context.ContextPolicy;
import io.github.kongweiguang.ja.agent.context.ContextUsage;
import io.github.kongweiguang.ja.agent.context.DefaultCompactionStrategy;
import io.github.kongweiguang.ja.agent.context.DefaultTokenEstimator;
import io.github.kongweiguang.ja.agent.context.ModelSummaryGenerator;
import io.github.kongweiguang.ja.agent.context.PromptSection;
import io.github.kongweiguang.ja.agent.context.SummaryGenerator;
import io.github.kongweiguang.ja.agent.extension.AgentExtension;
import io.github.kongweiguang.ja.agent.governance.CostEstimator;
import io.github.kongweiguang.ja.agent.governance.CostPolicy;
import io.github.kongweiguang.ja.agent.governance.MoneyAmount;
import io.github.kongweiguang.ja.agent.governance.RunBudget;
import io.github.kongweiguang.ja.agent.governance.guardrail.ContentLengthGuardrail;
import io.github.kongweiguang.ja.agent.governance.guardrail.PiiRedactionGuardrail;
import io.github.kongweiguang.ja.agent.governance.guardrail.PromptInjectionGuardrail;
import io.github.kongweiguang.ja.agent.execution.intent.OutcomeDisposition;
import io.github.kongweiguang.ja.agent.execution.intent.OutcomeResolutionRequest;
import io.github.kongweiguang.ja.agent.execution.intent.ToolIntent;
import io.github.kongweiguang.ja.agent.execution.intent.ToolIntentState;
import io.github.kongweiguang.ja.agent.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.middleware.GuardrailDecision;
import io.github.kongweiguang.ja.agent.middleware.ToolGuardrail;
import io.github.kongweiguang.ja.agent.output.OutputContract;
import io.github.kongweiguang.ja.agent.output.OutputStrategyMode;
import io.github.kongweiguang.ja.agent.profile.AccessScope;
import io.github.kongweiguang.ja.agent.profile.RunProfile;
import io.github.kongweiguang.ja.agent.profile.RuntimeDescription;
import io.github.kongweiguang.ja.agent.profile.ValidationReport;
import io.github.kongweiguang.ja.agent.run.AgentRun;
import io.github.kongweiguang.ja.agent.run.DrainResult;
import io.github.kongweiguang.ja.agent.run.ProfileRunRequest;
import io.github.kongweiguang.ja.agent.run.RunKey;
import io.github.kongweiguang.ja.agent.run.RunOptions;
import io.github.kongweiguang.ja.agent.run.RunRequest;
import io.github.kongweiguang.ja.agent.run.RunState;
import io.github.kongweiguang.ja.agent.store.AgentStore;
import io.github.kongweiguang.ja.agent.store.CancelRequest;
import io.github.kongweiguang.ja.agent.store.CancelResult;
import io.github.kongweiguang.ja.agent.store.JournalEvent;
import io.github.kongweiguang.ja.agent.store.RunCommandAck;
import io.github.kongweiguang.ja.agent.store.RunStateSummary;
import io.github.kongweiguang.ja.agent.store.command.CommitResult;
import io.github.kongweiguang.ja.agent.session.EntryType;
import io.github.kongweiguang.ja.agent.delivery.LiveEventChannel;
import io.github.kongweiguang.ja.agent.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.session.SessionKey;
import io.github.kongweiguang.ja.agent.session.SessionReadView;
import io.github.kongweiguang.ja.agent.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.session.SessionTree;
import io.github.kongweiguang.ja.agent.session.attachment.StoredAttachment;
import io.github.kongweiguang.ja.agent.store.StoredRun;
import io.github.kongweiguang.ja.agent.store.command.SuspensionSubmitResult;
import io.github.kongweiguang.ja.agent.subrun.ChildRunHandle;
import io.github.kongweiguang.ja.agent.subrun.ChildRunRequest;
import io.github.kongweiguang.ja.agent.subrun.SubRunPolicy;
import io.github.kongweiguang.ja.agent.suspension.ApprovalAnswer;
import io.github.kongweiguang.ja.agent.suspension.ApprovalPolicy;
import io.github.kongweiguang.ja.agent.suspension.ChildWaitResult;
import io.github.kongweiguang.ja.agent.suspension.DefaultApprovalArgumentProjector;
import io.github.kongweiguang.ja.agent.suspension.ExternalCallAnswer;
import io.github.kongweiguang.ja.agent.suspension.InputSubmission;
import io.github.kongweiguang.ja.agent.suspension.SuspensionAnswer;
import io.github.kongweiguang.ja.agent.suspension.SuspensionBatch;
import io.github.kongweiguang.ja.agent.suspension.SuspensionItem;
import io.github.kongweiguang.ja.agent.suspension.SuspensionKind;
import io.github.kongweiguang.ja.agent.suspension.SuspensionSubmission;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.DefaultToolOutputProjector;
import io.github.kongweiguang.ja.agent.tool.InMemoryToolOutputStore;
import io.github.kongweiguang.ja.agent.tool.OffloadingToolOutputProjector;
import io.github.kongweiguang.ja.agent.tool.ReadToolOutputTool;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionPolicy;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionTarget;
import io.github.kongweiguang.ja.agent.tool.ToolFlags;
import io.github.kongweiguang.ja.agent.tool.ToolOutputSlice;
import io.github.kongweiguang.ja.agent.tool.ToolOutputStore;
import io.github.kongweiguang.ja.agent.tool.ToolResult;
import io.github.kongweiguang.ja.agent.tool.Tools;
import io.github.kongweiguang.ja.agent.tool.search.ToolSearchOptions;
import io.github.kongweiguang.ja.agent.trace.ExecutionTraceBridge;
import io.github.kongweiguang.ja.agent.trace.OperationalMetrics;
import io.github.kongweiguang.ja.ai.media.AttachmentPolicy;
import io.github.kongweiguang.ja.ai.media.AttachmentReader;
import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.json.JsonObject;
import io.github.kongweiguang.ja.ai.model.AttachmentContent;
import io.github.kongweiguang.ja.ai.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.model.ContentBlock;
import io.github.kongweiguang.ja.ai.model.DocumentContent;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.TextContent;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.model.ToolDefinition;
import io.github.kongweiguang.ja.ai.model.UserMessage;
import io.github.kongweiguang.ja.ai.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.spi.ProviderRegistry;
import io.github.kongweiguang.ja.ai.spi.RetryPolicy;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.domain.session.SessionTitle;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.mcp.McpExtension;
import io.github.kongweiguang.ja.mcp.McpCatalogSnapshot;
import io.github.kongweiguang.ja.mcp.McpServerStatus;
import io.github.kongweiguang.ja.skills.SkillCatalog;
import io.github.kongweiguang.ja.skills.SkillDocument;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaGuardrailProperties;
import io.github.kongweiguang.ja.spring.properties.JaProperties;
import io.github.kongweiguang.ja.spring.properties.JaToolOutputProperties;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HexFormat;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Clean-slate Ja 1.0 coordinator owning hot-swappable {@link AgentRuntime} generations,
 * server-side {@link RunProfile} definitions, and authoritative store-backed queries.
 *
 * <p>Replaces the legacy {@code RunRegistry} completely: every session, run, suspension, child-run,
 * tool-intent, and journal read queries the shared {@link AgentStore} directly. All Spring-owned
 * extensions are wrapped with {@link ResourceOwnership#BORROWED} so closing a replaced runtime
 * generation never tears down shared MCP or Skill beans.
 *
 * @author kongweiguang
 */
public final class DemoRuntimeManager implements AutoCloseable {
    /** Flagship default profile identifier for order refund analysis. */
    public static final String ORDER_ASSISTANT_PROFILE_ID = "order-assistant";
    /** Read-only child reviewer profile identifier. */
    public static final String RISK_REVIEWER_PROFILE_ID = "risk-reviewer";
    /** General-purpose assistant profile identifier. */
    public static final String GENERAL_ASSISTANT_PROFILE_ID = "general-assistant";
    /** Dedicated low-latency spoken-text profile identifier for LiveKit digital-human voice mode. */
    public static final String VOICE_ASSISTANT_PROFILE_ID = "voice-assistant";
    /** Dedicated non-blocking profile identifier for stateless protocol-compatibility endpoints. */
    public static final String COMPAT_ASSISTANT_PROFILE_ID = "compat-assistant";

    private static final Logger LOGGER = LoggerFactory.getLogger(DemoRuntimeManager.class);
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();
    private static final int SESSION_LIST_PAGE_SIZE = 200;
    private static final int MAX_COMMAND_IDEMPOTENCY_ENTRIES = 2_048;
    private static final int MAX_OUTPUT_STRATEGY_ENTRIES = 512;
    private static final int MAX_CHILD_TITLE_CODE_POINTS = 48;
    private static final Duration DRAIN_TIMEOUT = Duration.ofSeconds(5);
    private static final BigDecimal ONE_MILLION = new BigDecimal("1000000");
    private static final BigDecimal CACHE_READ_WEIGHT = new BigDecimal("0.25");
    private static final BigDecimal DEMO_INPUT_RATE_PER_MILLION = new BigDecimal("0.10");
    private static final BigDecimal DEMO_OUTPUT_RATE_PER_MILLION = new BigDecimal("0.40");
    private static final BigDecimal LIVE_INPUT_RATE_PER_MILLION = new BigDecimal("0.50");
    private static final BigDecimal LIVE_OUTPUT_RATE_PER_MILLION = new BigDecimal("2.00");
    private static final CostEstimator DEMO_COST_ESTIMATOR = demoCostEstimator();
    private static final Map<String, Set<String>> APPROVAL_ARGUMENT_ALLOWLIST = Map.of(
            "refund_order", Set.of("orderId", "amount", "reason", "refundMethod", "currency"),
            "check_inventory", Set.of("orderId", "sku"),
            "query_order", Set.of("orderId"));
    private static final DefaultApprovalArgumentProjector APPROVAL_ARGUMENT_PROJECTOR =
            DefaultApprovalArgumentProjector.withAllowedFields(APPROVAL_ARGUMENT_ALLOWLIST);

    private static final Set<String> ORDER_ASSISTANT_TOOLS = Set.of(
            "query_order",
            "check_inventory",
            "refund_order",
            "ask_user",
            "delegate_subtask",
            "wait_subtasks",
            "get_subtask_result",
            "cancel_subtask",
            "read_skill",
            "browser_capture_context",
            "generate_large_report",
            ReadToolOutputTool.TOOL_NAME,
            "lookup_invoice",
            "inspect_service_health",
            "query_support_ticket",
            "get_sla_policy");
    private static final Set<String> RISK_REVIEWER_TOOLS = Set.of(
            "query_order",
            "check_inventory",
            "calculate");
    private static final Set<String> GENERAL_ASSISTANT_TOOLS = Set.of(
            "system_time",
            "calculate",
            "server_metrics",
            "knowledge_search",
            "batch_diagnostic_job",
            "query_order",
            "check_inventory",
            "refund_order",
            "ask_user",
            "delegate_subtask",
            "wait_subtasks",
            "get_subtask_result",
            "cancel_subtask",
            "read_skill",
            "browser_capture_context",
            "generate_large_report",
            ReadToolOutputTool.TOOL_NAME,
            "lookup_invoice",
            "inspect_service_health",
            "query_support_ticket",
            "get_sla_policy");
    private static final Set<String> VOICE_ASSISTANT_TOOLS = Set.of(
            "system_time",
            "calculate",
            "server_metrics",
            "knowledge_search",
            "query_order",
            "check_inventory",
            "read_skill");
    /**
     * Non-suspending tool allowlist for protocol-compat runs: includes read-only/diagnostic tools
     * and the 4 deferred tools so {@code tool_search} works end-to-end, while excluding
     * suspension-producing tools ({@code refund_order}, {@code ask_user},
     * {@code browser_capture_context}, and {@code wait_subtasks}) so stateless compat callers can
     * never orphan a {@code SUSPENDED} run and block {@code PUT /api/v1/config}.
     */
    private static final Set<String> COMPAT_ASSISTANT_TOOLS = Set.of(
            "system_time",
            "calculate",
            "server_metrics",
            "knowledge_search",
            "batch_diagnostic_job",
            "query_order",
            "check_inventory",
            "read_skill",
            "generate_large_report",
            ReadToolOutputTool.TOOL_NAME,
            "lookup_invoice",
            "inspect_service_health",
            "query_support_ticket",
            "get_sla_policy");

    private final Object lifecycleLock = new Object();
    private final AgentStore store;
    private final LiveEventChannel liveEventChannel;
    private final EventDelivery eventDelivery;
    private final HttpTransport httpTransport;
    private final RetryPolicy retryPolicy;
    private final ObjectProvider<ModelProvider> modelProviders;
    private final DemoCredentialResolver credentialResolver;
    private final JaProperties properties;
    private final DemoProperties demoProperties;
    private final JaToolBeanScanner toolScanner;
    private final ConfigurableApplicationContext applicationContext;
    private final ObjectProvider<AgentTool> agentTools;
    private final ObjectProvider<AgentExtension> extensions;
    private final ObjectProvider<AgentMiddleware> middlewares;
    private final ObjectProvider<ToolGuardrail> guardrails;
    private final ObjectProvider<PromptSection> promptSections;
    private final SkillCatalog skillCatalog;
    private final McpExtension mcpExtension;
    private final DemoBackendTools backendTools;
    private final DemoRefundLedger refundLedger;
    private final AuditMiddleware auditMiddleware;
    private final ObjectProvider<OperationalMetrics> operationalMetricsProvider;
    private final ObjectProvider<ExecutionTraceBridge> traceBridgeProvider;
    private final ToolOutputStore toolOutputStore;
    private final ToolSearchOptions toolSearchOptions;
    private final AtomicReference<Generation> currentGeneration = new AtomicReference<>();
    private final Set<SessionKey> inFlightDrillArms = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<SessionKey, Object> sessionCommandLocks = new ConcurrentHashMap<>();
    private final Map<CommandIdempotencyKey, CommandIdempotencyEntry> commandIdempotencyCache =
            boundedLruMap(MAX_COMMAND_IDEMPOTENCY_ENTRIES);
    private final Map<RunKey, String> effectiveOutputStrategies =
            boundedLruMap(MAX_OUTPUT_STRATEGY_ENTRIES);
    private final OutputMetadataCache outputMetadataCache = new OutputMetadataCache();

    private volatile boolean closed;

    /** Creates the coordinator and builds the initial immutable runtime generation. */
    public DemoRuntimeManager(
            AgentStore store,
            LiveEventChannel liveEventChannel,
            EventDelivery eventDelivery,
            HttpTransport httpTransport,
            RetryPolicy retryPolicy,
            ObjectProvider<ModelProvider> modelProviders,
            DemoCredentialResolver credentialResolver,
            JaProperties properties,
            DemoProperties demoProperties,
            JaToolBeanScanner toolScanner,
            ConfigurableApplicationContext applicationContext,
            ObjectProvider<AgentTool> agentTools,
            ObjectProvider<AgentExtension> extensions,
            ObjectProvider<AgentMiddleware> middlewares,
            ObjectProvider<ToolGuardrail> guardrails,
            ObjectProvider<PromptSection> promptSections,
            SkillCatalog skillCatalog,
            McpExtension mcpExtension,
            DemoBackendTools backendTools,
            DemoRefundLedger refundLedger,
            AuditMiddleware auditMiddleware,
            ObjectProvider<OperationalMetrics> operationalMetricsProvider,
            ObjectProvider<ExecutionTraceBridge> traceBridgeProvider,
            ToolOutputStore toolOutputStore,
            ToolSearchOptions toolSearchOptions) {
        this.store = Objects.requireNonNull(store, "store");
        this.liveEventChannel = Objects.requireNonNull(liveEventChannel, "liveEventChannel");
        this.eventDelivery = Objects.requireNonNull(eventDelivery, "eventDelivery");
        this.httpTransport = Objects.requireNonNull(httpTransport, "httpTransport");
        this.retryPolicy = Objects.requireNonNull(retryPolicy, "retryPolicy");
        this.modelProviders = Objects.requireNonNull(modelProviders, "modelProviders");
        this.credentialResolver = Objects.requireNonNull(credentialResolver, "credentialResolver");
        this.properties = Objects.requireNonNull(properties, "properties");
        this.demoProperties = Objects.requireNonNull(demoProperties, "demoProperties");
        this.toolScanner = Objects.requireNonNull(toolScanner, "toolScanner");
        this.applicationContext = Objects.requireNonNull(applicationContext, "applicationContext");
        this.agentTools = Objects.requireNonNull(agentTools, "agentTools");
        this.extensions = Objects.requireNonNull(extensions, "extensions");
        this.middlewares = Objects.requireNonNull(middlewares, "middlewares");
        this.guardrails = Objects.requireNonNull(guardrails, "guardrails");
        this.promptSections = Objects.requireNonNull(promptSections, "promptSections");
        this.skillCatalog = Objects.requireNonNull(skillCatalog, "skillCatalog");
        this.mcpExtension = Objects.requireNonNull(mcpExtension, "mcpExtension");
        this.backendTools = Objects.requireNonNull(backendTools, "backendTools");
        this.refundLedger = Objects.requireNonNull(refundLedger, "refundLedger");
        this.auditMiddleware = Objects.requireNonNull(auditMiddleware, "auditMiddleware");
        this.operationalMetricsProvider = operationalMetricsProvider;
        this.traceBridgeProvider = traceBridgeProvider;
        this.toolOutputStore = toolOutputStore != null
                ? toolOutputStore
                : new InMemoryToolOutputStore();
        this.toolSearchOptions = toolSearchOptions == null
                ? ToolSearchOptions.disabled()
                : toolSearchOptions;

        RuntimeConfig initial = RuntimeConfig.from(
                properties, demoProperties, safeEnvironment(applicationContext));
        ResolvedRoute initialRoute = RuntimeRouteFactory.resolveRoute(initial);
        DemoCredentialResolver.RouteScopedCredentials initialCredentials =
                credentialResolver.prepare(initialRoute, null, false);
        ProviderRegistry initialRegistry = buildProviderRegistry(initialCredentials);
        AgentRuntime initialRuntime = buildRuntime(initialRoute, initialCredentials, initialRegistry);
        credentialResolver.commit(initialCredentials);
        RuntimeSnapshot initialSnapshot = new RuntimeSnapshot(
                initial, initialCredentials, initialRegistry, initialRuntime.model().capabilities());
        currentGeneration.set(new Generation(initialSnapshot, initialRuntime));
    }

    /** Returns the shared Ja 1.0 {@link AgentStore} across all runtime generations. */
    public AgentStore store() {
        return store;
    }

    /** Returns the shared dual-cursor {@link EventDelivery} engine. */
    public EventDelivery eventDelivery() {
        return eventDelivery;
    }

    /** Returns the authoritative process-wide live stream epoch. */
    public long streamEpoch() {
        return eventDelivery.streamEpoch();
    }

    /** Returns the current immutable runtime generation. */
    public AgentRuntime currentRuntime() {
        return currentGeneration.get().runtime();
    }

    /** Returns one atomic snapshot of config, route-scoped credentials, and provider registry. */
    public RuntimeSnapshot currentSnapshot() {
        return currentGeneration.get().snapshot();
    }

    /** Returns the current non-secret configuration snapshot. */
    public RuntimeConfig currentConfig() {
        return currentSnapshot().config();
    }

    /** Returns the active model's truthful capabilities from the same atomic snapshot. */
    public ModelCapabilities currentModelCapabilities() {
        return currentSnapshot().modelCapabilities();
    }

    /**
     * Returns the registered text-chat {@link RunProfile} list in stable presentation order.
     *
     * <p>Internal channel profiles ({@link #VOICE_ASSISTANT_PROFILE_ID} and
     * {@link #COMPAT_ASSISTANT_PROFILE_ID}) are intentionally excluded so voice and protocol-compat
     * orchestration stay isolated from the Studio text-chat profile selector.
     */
    public List<RunProfile> profiles() {
        Map<String, RunProfile> map = currentRuntime().profiles();
        List<RunProfile> ordered = new ArrayList<>();
        for (String id : List.of(
                ORDER_ASSISTANT_PROFILE_ID, RISK_REVIEWER_PROFILE_ID, GENERAL_ASSISTANT_PROFILE_ID)) {
            RunProfile found = map.get(id);
            if (found != null) {
                ordered.add(found);
            }
        }
        map.forEach((id, profile) -> {
            if (!VOICE_ASSISTANT_PROFILE_ID.equals(id)
                    && !COMPAT_ASSISTANT_PROFILE_ID.equals(id)
                    && !ordered.contains(profile)) {
                ordered.add(profile);
            }
        });
        return List.copyOf(ordered);
    }

    /** Returns the dedicated voice-mode {@link RunProfile} from the active runtime generation. */
    public Optional<RunProfile> voiceProfile() {
        return currentRuntime().findProfile(VOICE_ASSISTANT_PROFILE_ID);
    }

    /** Returns the dedicated protocol-compat {@link RunProfile} from the active runtime generation. */
    public Optional<RunProfile> compatProfile() {
        return currentRuntime().findProfile(COMPAT_ASSISTANT_PROFILE_ID);
    }

    /** Returns the frozen tool catalog snapshot. */
    public List<AgentTool> tools() {
        return currentRuntime().tools().tools();
    }

    /** Returns whether deferred tool discovery ({@code tool_search}) is enabled on the active runtime. */
    public boolean toolSearchEnabled() {
        return currentRuntime().toolSearchOptions().enabled();
    }

    /** Returns the reloadable skill catalog. */
    public SkillCatalog skillCatalog() {
        return skillCatalog;
    }

    /** Reads one complete skill document by validated name. */
    public Optional<SkillDocument> readSkill(String name) {
        return skillCatalog.read(name);
    }

    /** Returns the shared refund side-effect ledger. */
    public DemoRefundLedger refundLedger() {
        return refundLedger;
    }

    /** Returns real {@code LoopGuard} notices captured for one run. */
    public List<AuditMiddleware.LoopGuardNotice> loopGuardNotices(RunKey runKey) {
        return auditMiddleware.loopGuardNotices(runKey);
    }

    /** Returns guardrail trigger notices captured for one run. */
    public List<AuditMiddleware.GuardrailNotice> guardrailNotices(RunKey runKey) {
        return auditMiddleware.guardrailNotices(runKey);
    }

    /** Returns forwarded child live events captured for one run. */
    public List<AuditMiddleware.SubRunLiveEvent> forwardedSubRunEvents(RunKey runKey) {
        return auditMiddleware.forwardedSubRunEvents(runKey);
    }

    /** Returns the shared {@link ToolOutputStore} backing offloaded large tool outputs. */
    public ToolOutputStore toolOutputStore() {
        return toolOutputStore;
    }

    /** Reads or searches an offloaded tool output strictly owned by the operator's session. */
    public ToolOutputSlice readToolOutput(
            String sessionId,
            String outputId,
            int startLine,
            int maxLines,
            String query,
            DemoOperatorContext operator) {
        AgentSession session = session(sessionId, operator);
        String id = requireId(outputId, "outputId");
        int boundedMaxLines = Math.max(1, Math.min(maxLines <= 0 ? 200 : maxLines, ReadToolOutputTool.MAX_LINES_LIMIT));
        Optional<ToolOutputSlice> slice;
        if (query != null && !query.isBlank()) {
            slice = toolOutputStore.search(session.key(), id, query, boundedMaxLines);
        } else {
            int safeStartLine = Math.max(1, startLine);
            slice = toolOutputStore.readLines(session.key(), id, safeStartLine, boundedMaxLines);
        }
        return slice.orElseThrow(() -> new DemoNotFoundException("Tool output not found: " + id));
    }

    /** Returns a bounded attachment reader configured with the active runtime's limits. */
    public AttachmentReader attachmentReader() {
        return new AttachmentReader(currentRuntime().attachmentLimits());
    }

    /** Returns redacted runtime description paired with local validation issues and real store mode. */
    public RuntimeDiagnostics diagnostics() {
        ensureOpen();
        AgentRuntime runtime = currentRuntime();
        RuntimeDescription description = runtime.describe();
        ValidationReport validation = runtime.validate();
        return new RuntimeDiagnostics(description, validation, resolveStoreMode());
    }

    /** Derives the truthful persistence backend name from the active {@link AgentStore} type. */
    private String resolveStoreMode() {
        String typeName = store.getClass().getSimpleName().toLowerCase(Locale.ROOT);
        if (typeName.contains("jdbc")) {
            return "jdbc";
        }
        if (typeName.contains("jsonl") || typeName.contains("local")) {
            return "local";
        }
        if (typeName.contains("inmemory") || typeName.contains("memory")) {
            return "memory";
        }
        return "custom";
    }

    /** Returns MCP server statuses with version markers while isolating integration failures. */
    public List<McpServerSnapshot> mcpServerSnapshots() {
        try {
            List<McpServerStatus> statuses = mcpExtension.statuses();
            Map<String, McpCatalogSnapshot> catalogs = mcpExtension.catalogSnapshots();
            List<McpServerSnapshot> result = new ArrayList<>(statuses.size());
            for (McpServerStatus status : statuses) {
                McpCatalogSnapshot catalog = catalogs.get(status.serverId());
                long version = catalog == null ? mcpExtension.version() : catalog.version();
                result.add(new McpServerSnapshot(status, version));
            }
            return List.copyOf(result);
        } catch (RuntimeException error) {
            LOGGER.warn("MCP status snapshot unavailable: {}", error.getClass().getSimpleName());
            return List.of();
        }
    }

    /** Refreshes the MCP extension snapshot cleanly and returns the requested server's view. */
    public McpServerSnapshot refreshMcpServer(String serverId) {
        String id = requireId(serverId, "serverId");
        ensureOpen();
        currentRuntime().refreshExtension(McpExtension.ID);
        return mcpServerSnapshots().stream()
                .filter(item -> id.equals(item.status().serverId()))
                .findFirst()
                .orElseThrow(() -> new DemoNotFoundException("MCP server not found: " + id));
    }

    /** Counts actively running, suspended, unknown-outcome runs and total cost via store aggregation. */
    public RunStateCounts runStateCounts() {
        ensureOpen();
        RunStateSummary summary = store.summarizeRunStates();
        return new RunStateCounts(
                summary.activeRuns(),
                summary.waitingRuns(),
                summary.unknownOutcomeRuns(),
                summary.totalEstimatedCost());
    }

    /** Counts actively running executions across all durable sessions. */
    public int activeRunCount() {
        return runStateCounts().activeRuns();
    }

    /** Counts suspended runs waiting on approval, input, or child waits. */
    public int waitingRunCount() {
        return runStateCounts().waitingRuns();
    }

    /** Counts runs currently blocked in {@link RunState#OUTCOME_UNKNOWN}. */
    public int unknownOutcomeRunCount() {
        return runStateCounts().unknownOutcomeRuns();
    }

    /** Sums estimated monetary cost across all persisted runs when pricing is present. */
    public BigDecimal totalEstimatedCost() {
        return runStateCounts().totalEstimatedCost();
    }

    /**
     * Previews and validates a partial config update with zero mutation, no runtime swap, and
     * no secret retention or echo.
     */
    public ConfigPreview validateConfig(RuntimeConfigUpdate update) {
        Objects.requireNonNull(update, "update");
        ensureOpen();
        RuntimeConfig current = currentConfig();
        String requestedAuthMode = null;
        try {
            if (update.authenticationMode() != null && !update.authenticationMode().isBlank()) {
                requestedAuthMode = RuntimeConfig.normalizeAuthenticationMode(
                        update.authenticationMode());
            }
            RuntimeConfig next = RuntimeRouteFactory.mergedConfig(current, update);
            ResolvedRoute route = RuntimeRouteFactory.resolveRoute(next);
            return new ConfigPreview(
                    true,
                    next.isDemo() ? null : route.endpoint().toString(),
                    route.normalizedOrigin(),
                    next.authenticationMode(),
                    null);
        } catch (IllegalArgumentException | JaException error) {
            String fallbackAuthMode = requestedAuthMode != null
                    ? requestedAuthMode
                    : current.authenticationMode();
            String message = error.getMessage();
            if (message == null || message.isBlank()) {
                message = "Invalid configuration";
            } else if (update.apiKey() != null && !update.apiKey().isBlank()) {
                message = message.replace(update.apiKey(), "<redacted>");
            }
            return new ConfigPreview(false, null, null, fallbackAuthMode, message);
        }
    }

    /**
     * Hot-swaps the runtime only after closing reservations on the outgoing generation and finding
     * no in-flight initiators or nonterminal durable runs in one store pass.
     *
     * <p>The gate and the scan share {@code lifecycleLock}; this prevents a suspension resume or
     * child admission from entering between the check and publication.
     */
    public RuntimeConfig updateConfig(RuntimeConfigUpdate update) {
        return applyConfigUpdate(update).config();
    }

    /**
     * Applies a validated partial configuration change and returns the exact committed snapshot
     * (config + route-scoped credentials + capabilities) so REST responses stay atomic.
     */
    public RuntimeSnapshot updateConfigSnapshot(RuntimeConfigUpdate update) {
        return applyConfigUpdate(update);
    }

    /** Shared hot-swap implementation returning the newly published immutable snapshot. */
    private RuntimeSnapshot applyConfigUpdate(RuntimeConfigUpdate update) {
        Objects.requireNonNull(update, "update");
        Generation previous;
        RuntimeSnapshot nextSnapshot;
        synchronized (lifecycleLock) {
            ensureOpen();
            previous = currentGeneration.get();
            previous.beginSwitch();
            boolean published = false;
            try {
                if (previous.reservationCount() > 0 || hasNonTerminalRuns()) {
                    throw new SessionConflictException(
                            "runtime", "Cannot update configuration while runs are active or suspended");
                }
                RuntimeConfig nextConfig = RuntimeRouteFactory.mergedConfig(
                        previous.snapshot().config(), update);
                ResolvedRoute nextRoute = RuntimeRouteFactory.resolveRoute(nextConfig);
                DemoCredentialResolver.RouteScopedCredentials nextCredentials = credentialResolver.prepare(
                        nextRoute, update.apiKey(), Boolean.TRUE.equals(update.clearApiKey()));
                ProviderRegistry nextRegistry = buildProviderRegistry(nextCredentials);
                AgentRuntime nextRuntime = buildRuntime(nextRoute, nextCredentials, nextRegistry);
                credentialResolver.commit(nextCredentials);
                nextSnapshot = new RuntimeSnapshot(
                        nextConfig, nextCredentials, nextRegistry, nextRuntime.model().capabilities());
                currentGeneration.set(new Generation(nextSnapshot, nextRuntime));
                published = true;
            } finally {
                if (!published) {
                    previous.cancelSwitch();
                }
            }
        }
        drainAndCloseRuntime(previous.runtime(), "hot-swap");
        return nextSnapshot;
    }

    /** Checks for any non-terminal durable run via single store-level aggregation. */
    private boolean hasNonTerminalRuns() {
        RunStateSummary summary = store.summarizeRunStates();
        return summary.activeRuns() > 0
                || summary.waitingRuns() > 0
                || summary.unknownOutcomeRuns() > 0;
    }

    /** Creates a durable session inside the resolved operator's partition. */
    public SessionSnapshot createSession(String title, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        synchronized (lifecycleLock) {
            ensureOpen();
            String normalizedTitle = SessionTitle.createOrDefault(title).value();
            SessionKey key = operator.sessionKey(UUID.randomUUID().toString());
            SessionSnapshot created = store.create(key, normalizedTitle, Map.of());
            currentRuntime().openSession(key);
            return created;
        }
    }

    /**
     * Opens or creates an isolated voice session inside a caller-supplied voice partition
     * ({@code userId + ":voice"}) so voice turns share the live {@link AgentRuntime} without ever
     * appearing in {@link #listSessions(DemoOperatorContext)}.
     *
     * <p>Tolerates a concurrent first-time creation race with {@link #startVoiceRun} by catching
     * {@link SessionConflictException} and re-reading the persisted snapshot.
     */
    public SessionSnapshot openOrCreateVoiceSession(SessionKey voiceSessionKey, String title) {
        Objects.requireNonNull(voiceSessionKey, "voiceSessionKey");
        synchronized (lifecycleLock) {
            ensureOpen();
            SessionSnapshot snapshot = ensureVoiceSessionSnapshot(voiceSessionKey, title);
            currentRuntime().openSession(voiceSessionKey);
            return snapshot;
        }
    }

    /**
     * Starts a free-text low-latency voice turn on the current runtime generation while holding a
     * {@link GenerationReservation} across admission.
     *
     * <p>Explicitly forces {@link ThinkingLevel#OFF}, {@code outputContract = null}, and
     * {@code useProfileDefaults = false} so voice responses never stream JSON contracts or spend
     * TTFT budget on deep reasoning. First-time voice session creation is idempotent against
     * concurrent callers so racing turns never fail with {@link SessionConflictException}.
     */
    public AgentRun<?> startVoiceRun(
            SessionKey voiceSessionKey, String text, String operationKey) {
        Objects.requireNonNull(voiceSessionKey, "voiceSessionKey");
        String prompt = requireText(text, "text", 20_000);
        String opKey = normalizeOperationKey(operationKey);
        if (opKey == null) {
            opKey = "voice-op-" + UUID.randomUUID();
        }
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentRuntime runtime = reservation.generation().runtime();
            ensureVoiceSessionSnapshot(voiceSessionKey, "语音对话");
            AgentSession session = runtime.openSession(voiceSessionKey);
            RunOptions options = RunOptions.builder()
                    .thinkingLevel(ThinkingLevel.OFF)
                    .build();
            return startTypedRun(
                    session,
                    UserMessage.text(prompt),
                    VOICE_ASSISTANT_PROFILE_ID,
                    options,
                    null,
                    false,
                    opKey);
        }
    }

    /**
     * Idempotently ensures the isolated voice session exists in the backing store without holding
     * {@code lifecycleLock} on hot voice turn paths; if another thread creates the same key first,
     * the resulting {@link SessionConflictException} is resolved by re-querying the store.
     */
    private SessionSnapshot ensureVoiceSessionSnapshot(SessionKey voiceSessionKey, String title) {
        Optional<SessionSnapshot> existing = store.find(voiceSessionKey);
        if (existing.isPresent()) {
            return existing.get();
        }
        try {
            return store.create(
                    voiceSessionKey,
                    SessionTitle.createOrDefault(title == null || title.isBlank() ? "语音对话" : title)
                            .value(),
                    Map.of("channel", "voice"));
        } catch (SessionConflictException concurrentCreate) {
            return store.find(voiceSessionKey).orElseThrow(() -> concurrentCreate);
        }
    }

    /**
     * Starts an isolated protocol-compat run under a dedicated compat session partition so gateway
     * smoke tests and external SDK clients never clutter Studio user sessions or inherit
     * structured-output contracts.
     */
    public AgentRun<String> startCompatRun(
            SessionKey compatSessionKey,
            RunRequest<String> request,
            String protocolId) {
        Objects.requireNonNull(compatSessionKey, "compatSessionKey");
        Objects.requireNonNull(request, "request");
        String normalizedProtocol = protocolId == null || protocolId.isBlank()
                ? "compat"
                : protocolId.trim();
        String opKey = normalizeOperationKey(request.operationKey());
        if (opKey == null) {
            opKey = "compat-" + normalizedProtocol + "-" + UUID.randomUUID();
        }
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentRuntime runtime = reservation.generation().runtime();
            ensureCompatSessionSnapshot(
                    compatSessionKey, "Protocol Compat (" + normalizedProtocol + ")", normalizedProtocol);
            AgentSession session = runtime.openSession(compatSessionKey);
            RunRequest<String> effective = new RunRequest<>(
                    request.message(),
                    opKey,
                    COMPAT_ASSISTANT_PROFILE_ID,
                    request.options(),
                    null);
            return session.start(effective);
        }
    }

    /**
     * Idempotently creates an isolated compat session snapshot without holding {@code lifecycleLock};
     * concurrent first-time creations on the same thread/session key resolve cleanly via store lookup.
     */
    private SessionSnapshot ensureCompatSessionSnapshot(
            SessionKey compatSessionKey, String title, String protocolId) {
        Optional<SessionSnapshot> existing = store.find(compatSessionKey);
        if (existing.isPresent()) {
            return existing.get();
        }
        try {
            return store.create(
                    compatSessionKey,
                    SessionTitle.createOrDefault(title).value(),
                    Map.of("channel", "protocol-compat", "protocol", protocolId));
        } catch (SessionConflictException concurrentCreate) {
            return store.find(compatSessionKey).orElseThrow(() -> concurrentCreate);
        }
    }

    /**
     * Durably and cooperatively cancels a voice run under a generation reservation so barge-in or
     * session teardown cleanly converges the underlying Ja run.
     */
    public Optional<CancelResult> cancelVoiceRun(
            SessionKey voiceSessionKey, String runId, String actor, String reason) {
        Objects.requireNonNull(voiceSessionKey, "voiceSessionKey");
        String normalizedRunId = requireId(runId, "runId");
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentRuntime runtime = reservation.generation().runtime();
            RunKey runKey = RunKey.of(voiceSessionKey, normalizedRunId);
            if (store.findRun(runKey).isEmpty()) {
                return Optional.empty();
            }
            AgentSession session = runtime.openSession(voiceSessionKey);
            String cancelActor = actor == null || actor.isBlank() ? "voice-session" : actor.trim();
            String cancelReason = reason == null || reason.isBlank()
                    ? "voice-barge-in"
                    : reason.trim();
            String opKey = "voice-cancel:" + normalizedRunId + ":" + UUID.randomUUID();
            return Optional.of(session.cancel(
                    normalizedRunId,
                    new CancelRequest(runKey, opKey, cancelActor, cancelReason)));
        }
    }

    /**
     * Lists top-level durable sessions owned by the resolved operator, newest first.
     *
     * <p>Internal subtask sessions are identified strictly by the trusted {@code parentSessionId}
     * metadata written during child admission rather than by session-id prefix conventions.
     * Excluded child sessions remain directly accessible through {@link #session(String,
     * DemoOperatorContext)}.
     */
    public List<SessionSnapshot> listSessions(DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        ensureOpen();
        List<SessionSnapshot> result = new ArrayList<>();
        int offset = 0;
        while (true) {
            List<SessionSnapshot> page = store.listSessions(
                    operator.tenantId(), operator.userId(), SESSION_LIST_PAGE_SIZE, offset);
            for (SessionSnapshot snapshot : page) {
                if (!isInternalSubtaskSession(snapshot)) {
                    result.add(snapshot);
                }
            }
            if (page.size() < SESSION_LIST_PAGE_SIZE) {
                return List.copyOf(result);
            }
            offset += page.size();
        }
    }

    /** Identifies internal delegated child sessions from store-backed session metadata. */
    private static boolean isInternalSubtaskSession(SessionSnapshot snapshot) {
        return snapshot != null
                && snapshot.metadata() != null
                && snapshot.metadata().containsKey("parentSessionId");
    }

    /** Returns an owned session facade or throws {@link DemoNotFoundException}. */
    public AgentSession session(String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        return session(operator.sessionKey(requireId(sessionId, "sessionId")));
    }

    /** Returns a session facade after an explicit store existence and ownership check. */
    public AgentSession session(SessionKey key) {
        ensureOpen();
        Objects.requireNonNull(key, "key");
        if (store.find(key).isEmpty()) {
            throw new DemoNotFoundException("Session not found: " + key.sessionId());
        }
        return currentRuntime().getSession(key);
    }

    /** Renames an owned session via optimistic metadata CAS. */
    public SessionSnapshot renameSession(
            String sessionId, String title, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        String normalizedTitle = SessionTitle.required(title).value();
        AgentSession session = session(id, operator);
        for (int attempt = 0; attempt < 8; attempt++) {
            SessionSnapshot snapshot = store.find(session.key())
                    .orElseThrow(() -> new DemoNotFoundException("Session not found: " + id));
            try {
                return store.updateMetadata(
                        session.key(), snapshot.version(), normalizedTitle, snapshot.metadata());
            } catch (SessionConflictException conflict) {
                if (attempt == 7) {
                    throw conflict;
                }
            }
        }
        throw new SessionConflictException(id, "Session metadata kept changing during rename");
    }

    /**
     * Executes manual session compaction while holding a generation reservation so hot-swaps
     * cannot close the runtime generation before compaction completes.
     */
    public CompactionOutcome compactSession(
            String sessionId, CompactionRequest request, DemoOperatorContext operator) {
        Objects.requireNonNull(request, "request");
        Objects.requireNonNull(operator, "operator");
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentSession session = sessionOn(
                    reservation.generation().runtime(),
                    operator.sessionKey(requireId(sessionId, "sessionId")));
            return session.compact(request);
        }
    }

    /**
     * Switches the active branch tip for an owned session while reserving its runtime generation
     * so concurrent hot-swaps cannot close the active runtime mid-branch.
     */
    public SessionSnapshot branch(
            String sessionId, String targetEntryId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String target = requireId(targetEntryId, "targetEntryId");
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentSession session = sessionOn(
                    reservation.generation().runtime(),
                    operator.sessionKey(requireId(sessionId, "sessionId")));
            if (session.readTree().findEntry(target).isEmpty()) {
                throw new DemoNotFoundException("Session entry not found: " + target);
            }
            return session.branch(target);
        }
    }

    /** Permanently deletes an idle session inside the operator's partition. */
    public void deleteSession(String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        synchronized (lifecycleLock) {
            ensureOpen();
            SessionKey key = operator.sessionKey(requireId(sessionId, "sessionId"));
            if (store.find(key).isEmpty()) {
                throw new DemoNotFoundException("Session not found: " + key.sessionId());
            }
            for (StoredRun run : store.listRuns(key)) {
                if (!run.state().isTerminal()) {
                    throw new SessionConflictException(
                            key.sessionId(),
                            "Cannot delete session while run " + run.runId() + " is " + run.state());
                }
            }
            currentRuntime().deleteSession(key);
            backendTools.clearSessionDrills(key);
            auditMiddleware.clearSession(key);
            toolOutputStore.deleteBySession(key);
            sessionCommandLocks.remove(key);
            synchronized (commandIdempotencyCache) {
                commandIdempotencyCache.keySet().removeIf(entryKey -> key.equals(entryKey.sessionKey()));
            }
            synchronized (effectiveOutputStrategies) {
                effectiveOutputStrategies.keySet().removeIf(runKey -> key.equals(runKey.sessionKey()));
            }
        }
    }

    /** Looks up a durable operation binding scoped to the operator's session partition. */
    public Optional<StoredRun> findOperation(SessionKey key, String operationKey) {
        Objects.requireNonNull(key, "key");
        String normalized = normalizeOperationKey(operationKey);
        if (normalized == null) {
            return Optional.empty();
        }
        return store.findOperation(key, normalized)
                .flatMap(op -> store.findRun(RunKey.of(key, op.runId())));
    }

    /** Returns one stored attachment strictly scoped to the caller's session partition. */
    public Optional<StoredAttachment> findAttachment(
            String sessionId, String attachmentId, DemoOperatorContext operator) {
        AgentSession session = session(sessionId, operator);
        return store.findAttachment(session.key(), requireId(attachmentId, "attachmentId"));
    }

    /**
     * Starts a run under the unified Ja 1.0 {@link AgentSession#start(RunRequest)} admission
     * contract. Steering and follow-up commands must use {@link #sendCommand}.
     */
    public RunSubmissionResult startOrEnqueueRun(
            String sessionId,
            String text,
            List<AttachmentContent> attachments,
            String profileId,
            String outputContractId,
            String operationKey,
            String mode,
            Double temperature,
            Integer maxTokens,
            ThinkingLevel thinkingLevel,
            boolean drillOutcomeUnknown,
            DemoOperatorContext operator) {
        return startOrEnqueueRun(
                sessionId,
                text,
                attachments,
                profileId,
                outputContractId,
                operationKey,
                mode,
                temperature,
                maxTokens,
                thinkingLevel,
                drillOutcomeUnknown,
                null,
                null,
                operator);
    }

    /**
     * Starts a run with explicit output policy; a generation reservation keeps hot-switch from
     * closing the runtime while admission is still using it.
     */
    public RunSubmissionResult startOrEnqueueRun(
            String sessionId,
            String text,
            List<AttachmentContent> attachments,
            String profileId,
            String outputContractId,
            String operationKey,
            String mode,
            Double temperature,
            Integer maxTokens,
            ThinkingLevel thinkingLevel,
            boolean drillOutcomeUnknown,
            String outputMode,
            String outputStrategy,
            DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        if (mode != null && !mode.isBlank()) {
            String normalizedMode = mode.trim().toLowerCase(Locale.ROOT);
            if (!"start".equals(normalizedMode)) {
                throw JaException.invalidArgument(
                        "Unsupported run mode '" + mode
                                + "'. Use POST /api/v1/sessions/{sid}/runs/{rid}/commands for STEER or FOLLOW_UP.");
            }
        }

        String opKey = normalizeOperationKey(operationKey);
        if (opKey == null) {
            opKey = "op-" + UUID.randomUUID();
        }
        List<AttachmentContent> incoming = attachments == null ? List.of() : attachments;
        boolean hasText = text != null && !text.isBlank();
        if (!hasText && incoming.isEmpty()) {
            throw new IllegalArgumentException("text or attachments is required");
        }
        String prompt = hasText ? requireText(text, "text", 20_000) : null;
        // Pin the generation while validation and admission run outside lifecycleLock.
        try (GenerationReservation reservation = reserveGeneration()) {
            Generation generation = reservation.generation();
            if (drillOutcomeUnknown && !generation.snapshot().config().isDemo()) {
                throw JaException.invalidArgument(
                        "drillOutcomeUnknown is only allowed in DEMO mode");
            }
            AgentRuntime runtime = generation.runtime();
            String resolvedProfileId = profileId == null || profileId.isBlank()
                    ? runtime.defaultProfileId()
                    : profileId.trim();
            RunProfile profile = runtime.findProfile(resolvedProfileId)
                    .orElseThrow(() -> JaException.invalidArgument("Unknown profileId: " + resolvedProfileId));
            ResolvedOutputPolicy outputPolicy = resolveOutputPolicy(
                    profile, outputContractId, outputMode, outputStrategy);

            AttachmentPolicy policy = runtime.attachmentPolicy();
            List<ContentBlock> blocks = new ArrayList<>(incoming.size() + 1);
            if (prompt != null) {
                blocks.add(TextContent.of(prompt));
            }
            for (AttachmentContent attachment : incoming) {
                Objects.requireNonNull(attachment, "attachment");
                policy.validate(attachment);
                blocks.add(attachment);
            }
            UserMessage message = new UserMessage(List.copyOf(blocks));
            if (!incoming.isEmpty()) {
                policy.validate(List.of(message), runtime.model().capabilities());
            }

            AgentSession session = sessionOn(runtime, operator.sessionKey(id));
            String titleSource = prompt != null ? prompt : incoming.getFirst().mimeType();
            SessionTitleUpdater.updateIfDefault(session, store, titleSource);

            RunOptions options = RunOptions.builder()
                    .temperature(temperature)
                    .maxTokens(maxTokens)
                    .thinkingLevel(thinkingLevel)
                    .build();
            RunSubmissionResult submission;
            if (drillOutcomeUnknown) {
                // Arm only when no active run exists; resolved right after start using actual RunKey.
                submission = startRunWithDrill(
                        session, message, resolvedProfileId, options,
                        outputPolicy.contract(), outputPolicy.useProfileDefaults(), opKey);
            } else {
                AgentRun<?> run = startTypedRun(
                        session, message, resolvedProfileId, options,
                        outputPolicy.contract(), outputPolicy.useProfileDefaults(), opKey);
                StoredRun stored = store.findRun(run.runKey())
                        .orElseThrow(() -> new IllegalStateException("Started run missing from store"));
                submission = new RunSubmissionResult(
                        stored, DemoRunStateProjector.effectiveRunState(stored), opKey);
            }
            if (outputPolicy.effectiveStrategyName() != null) {
                effectiveOutputStrategies.put(
                        submission.run().key(), outputPolicy.effectiveStrategyName());
            }
            return submission;
        }
    }

    /**
     * Resolves explicit {@code outputMode} ({@code PROFILE_DEFAULT}, {@code NONE}, {@code CONTRACT})
     * and optional {@code outputStrategy} without conflating omitted contract with free text.
     */
    private static ResolvedOutputPolicy resolveOutputPolicy(
            RunProfile profile,
            String outputContractId,
            String outputMode,
            String outputStrategy) {
        String explicitContractId = outputContractId == null || outputContractId.isBlank()
                ? null
                : outputContractId.trim();
        OutputStrategyMode requestedStrategy = parseOutputStrategy(outputStrategy);
        String resolvedMode;
        if (outputMode == null || outputMode.isBlank()) {
            resolvedMode = explicitContractId != null ? "CONTRACT" : "PROFILE_DEFAULT";
        } else {
            resolvedMode = outputMode.trim().toUpperCase(Locale.ROOT);
        }
        return switch (resolvedMode) {
            case "NONE" -> {
                if (explicitContractId != null) {
                    throw JaException.invalidArgument(
                            "outputContractId cannot be specified when outputMode is NONE");
                }
                if (requestedStrategy != null) {
                    throw JaException.invalidArgument(
                            "outputStrategy cannot be specified when outputMode is NONE");
                }
                yield new ResolvedOutputPolicy(null, false, null);
            }
            case "CONTRACT" -> {
                if (explicitContractId == null) {
                    throw JaException.invalidArgument(
                            "outputContractId is required when outputMode is CONTRACT");
                }
                OutputContract<?> base = DemoOutputContracts.find(explicitContractId)
                        .orElseThrow(() -> JaException.invalidArgument(
                                "Unsupported outputContractId: " + explicitContractId))
                        .contract();
                OutputContract<?> effective = requestedStrategy != null
                        ? base.withStrategy(requestedStrategy)
                        : base;
                yield new ResolvedOutputPolicy(effective, false, effective.strategy().name());
            }
            case "PROFILE_DEFAULT" -> {
                if (explicitContractId != null) {
                    throw JaException.invalidArgument(
                            "outputContractId cannot be specified when outputMode is PROFILE_DEFAULT");
                }
                String defaultContractId = profile.defaultOutputContractId();
                if (requestedStrategy == null) {
                    String effectiveStrategy = defaultContractId == null
                            ? null
                            : DemoOutputContracts.find(defaultContractId)
                                    .map(reg -> reg.contract().strategy().name())
                                    .orElse(null);
                    yield new ResolvedOutputPolicy(null, true, effectiveStrategy);
                }
                if (defaultContractId == null) {
                    throw JaException.invalidArgument(
                            "outputStrategy requires an active output contract for profile: " + profile.id());
                }
                OutputContract<?> base = DemoOutputContracts.find(defaultContractId)
                        .orElseThrow(() -> JaException.invalidArgument(
                                "Default output contract is not registered: " + defaultContractId))
                        .contract();
                OutputContract<?> effective = base.withStrategy(requestedStrategy);
                yield new ResolvedOutputPolicy(effective, false, effective.strategy().name());
            }
            default -> throw JaException.invalidArgument(
                    "Invalid outputMode: " + outputMode + " (expected PROFILE_DEFAULT, NONE, or CONTRACT)");
        };
    }

    /** Parses an optional {@link OutputStrategyMode}, rejecting unknown values loudly. */
    private static OutputStrategyMode parseOutputStrategy(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return OutputStrategyMode.valueOf(raw.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException error) {
            throw JaException.invalidArgument(
                    "Invalid outputStrategy: " + raw
                            + " (expected AUTO, NATIVE_JSON_SCHEMA, or TOOL_FALLBACK)");
        }
    }

    /** Reserves the active generation without holding the lifecycle lock during caller work. */
    private GenerationReservation reserveGeneration() {
        synchronized (lifecycleLock) {
            ensureOpen();
            Generation generation = currentGeneration.get();
            if (generation.switching()) {
                throw new SessionConflictException("runtime", "Runtime generation is switching or draining");
            }
            generation.reserve();
            return new GenerationReservation(generation);
        }
    }

    /** Resolves an owned session handle against a specific captured runtime generation. */
    private AgentSession sessionOn(AgentRuntime runtime, SessionKey key) {
        Objects.requireNonNull(key, "key");
        if (store.find(key).isEmpty()) {
            throw new DemoNotFoundException("Session not found: " + key.sessionId());
        }
        return runtime.getSession(key);
    }

    /**
     * Starts a run and arms the single-shot post-side-effect OUTCOME_UNKNOWN drill before
     * background execution is dispatched, avoiding any arming race.
     */
    private RunSubmissionResult startRunWithDrill(
            AgentSession session,
            UserMessage message,
            String profileId,
            RunOptions options,
            OutputContract<?> contract,
            boolean useProfileDefaults,
            String operationKey) {
        SessionKey sessionKey = session.key();
        // Do not arm a pending session drill while another run or drill start is active in this session.
        if (store.listRuns(sessionKey).stream().anyMatch(existing -> !existing.state().isTerminal())
                || !inFlightDrillArms.add(sessionKey)) {
            AgentRun<?> run = startTypedRun(
                    session, message, profileId, options, contract, useProfileDefaults, operationKey);
            StoredRun stored = store.findRun(run.runKey())
                    .orElseThrow(() -> new IllegalStateException("Started run missing from store"));
            return new RunSubmissionResult(
                    stored, DemoRunStateProjector.effectiveRunState(stored), operationKey);
        }
        backendTools.armOutcomeUnknownDrillForSession(sessionKey);
        AgentRun<?> run;
        try {
            run = startTypedRun(
                    session, message, profileId, options, contract, useProfileDefaults, operationKey);
        } catch (Throwable error) {
            backendTools.clearOutcomeUnknownDrillForSession(sessionKey);
            throw error;
        } finally {
            inFlightDrillArms.remove(sessionKey);
        }
        RunKey runKey = run.runKey();
        backendTools.promoteSessionDrillToRun(sessionKey, runKey);
        run.result().whenComplete((ignored, error) -> {
            backendTools.clearOutcomeUnknownDrill(runKey);
            backendTools.clearOutcomeUnknownDrillForSession(sessionKey);
        });
        StoredRun stored = store.findRun(runKey)
                .orElseThrow(() -> new IllegalStateException("Started run missing from store"));
        return new RunSubmissionResult(
                stored, DemoRunStateProjector.effectiveRunState(stored), operationKey);
    }

    /**
     * Starts a run via {@link AgentSession#startWithProfileDefaults(ProfileRunRequest)} only when
     * {@code useProfileDefaults} is true; explicit {@code NONE} free-text runs pass {@code output = null}
     * directly to {@link AgentSession#start(RunRequest)} so they never inherit the profile contract.
     */
    @SuppressWarnings({"unchecked", "rawtypes"})
    private static AgentRun<?> startTypedRun(
            AgentSession session,
            UserMessage message,
            String profileId,
            RunOptions options,
            OutputContract<?> contract,
            boolean useProfileDefaults,
            String operationKey) {
        if (useProfileDefaults && contract == null) {
            ProfileRunRequest request = new ProfileRunRequest(message, operationKey, profileId, options);
            return session.startWithProfileDefaults(request);
        }
        RunRequest request = new RunRequest<>(message, operationKey, profileId, options, contract);
        return session.start(request);
    }

    /** Looks up one authoritative durable run strictly inside the caller's session partition. */
    public StoredRun requireRun(String sessionId, String runId, DemoOperatorContext operator) {
        AgentSession session = session(sessionId, operator);
        RunKey runKey = RunKey.of(session.key(), requireId(runId, "runId"));
        return store.findRun(runKey)
                .orElseThrow(() -> new DemoNotFoundException("Run not found: " + runId));
    }

    /** Looks up one owned durable run against a specific reserved runtime generation. */
    private StoredRun requireRunOn(
            AgentRuntime runtime, String sessionId, String runId, DemoOperatorContext operator) {
        AgentSession session = sessionOn(runtime, operator.sessionKey(requireId(sessionId, "sessionId")));
        RunKey runKey = RunKey.of(session.key(), requireId(runId, "runId"));
        return store.findRun(runKey)
                .orElseThrow(() -> new DemoNotFoundException("Run not found: " + runId));
    }

    /** Returns the highest committed milestone journal cursor for an owned run. */
    public long lastCursor(RunKey runKey) {
        return store.highWatermark(runKey);
    }

    /** Returns the currently open or ready suspension batch for an already-loaded run. */
    public Optional<SuspensionBatch> openSuspension(StoredRun run) {
        Objects.requireNonNull(run, "run");
        return store.findOpen(run.key());
    }

    /** Returns the currently open or ready suspension batch for an owned run. */
    public Optional<SuspensionBatch> openSuspension(
            String sessionId, String runId, DemoOperatorContext operator) {
        return openSuspension(requireRun(sessionId, runId, operator));
    }

    /** Finds the latest open suspension batch across an already-loaded run list. */
    public Optional<SuspensionBatch> openSuspensionForRuns(List<StoredRun> runs) {
        if (runs == null || runs.isEmpty()) {
            return Optional.empty();
        }
        for (int index = runs.size() - 1; index >= 0; index--) {
            StoredRun run = runs.get(index);
            if (run.state().isTerminal()) {
                continue;
            }
            Optional<SuspensionBatch> open = store.findOpen(run.key());
            if (open.isPresent()) {
                return open;
            }
        }
        return Optional.empty();
    }

    /** Finds the latest open suspension batch across all runs in a session, if any. */
    public Optional<SuspensionBatch> openSuspensionForSession(SessionKey sessionKey) {
        return openSuspensionForRuns(store.listRuns(sessionKey));
    }

    /** Dispatches {@code STEER}, {@code FOLLOW_UP}, or {@code CANCEL} without an explicit operation key. */
    public RunCommandResult sendCommand(
            String sessionId,
            String runId,
            String type,
            String text,
            String reason,
            DemoOperatorContext operator) {
        return sendCommand(sessionId, runId, type, text, reason, null, operator);
    }

    /**
     * Dispatches {@code STEER}, {@code FOLLOW_UP}, {@code CANCEL}, {@code PAUSE}, or {@code RESUME}
     * against an owned run while holding a single generation reservation so hot-swaps cannot close
     * the runtime mid-command.
     *
     * <p>For {@code CANCEL}, records a durable {@link CancelRequest} via
     * {@link AgentStore#requestCancel(CancelRequest)} so callers observe the truthful
     * {@link CancelResult} ({@code CANCEL_REQUESTED} vs terminal {@code CANCELLED}) even when the
     * target run is not currently loaded in the local session cache.
     */
    public RunCommandResult sendCommand(
            String sessionId,
            String runId,
            String type,
            String text,
            String reason,
            String operationKey,
            DemoOperatorContext operator) {
        String normalizedType = requireText(type, "type", 32).toUpperCase(Locale.ROOT);
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentRuntime runtime = reservation.generation().runtime();
            if ("PAUSE".equals(normalizedType)) {
                return pauseRunOn(runtime, sessionId, runId, reason, operator);
            }
            if ("RESUME".equals(normalizedType)) {
                return resumeRunOn(runtime, sessionId, runId, reason, operator);
            }
            StoredRun stored = requireRunOn(runtime, sessionId, runId, operator);
            AgentSession session = sessionOn(runtime, stored.sessionKey());
            switch (normalizedType) {
                case "STEER", "FOLLOW_UP" -> {
                    return dispatchActiveRunCommand(stored, session, normalizedType, text, operationKey);
                }
                case "CANCEL" -> {
                    String cancelReason = reason == null || reason.isBlank()
                            ? "Cancelled by operator " + operator.identity()
                            : reason.trim();
                    String cancelOpKey = normalizeOperationKey(operationKey);
                    if (cancelOpKey == null) {
                        cancelOpKey = "cancel:" + stored.runId() + ":" + UUID.randomUUID();
                    }
                    CancelResult cancelResult = session.cancel(
                            runId,
                            new CancelRequest(
                                    stored.key(), cancelOpKey, operator.identity(), cancelReason));
                    StoredRun refreshed = store.findRun(stored.key()).orElse(stored);
                    String reportedState = effectiveRunState(refreshed);
                    boolean terminal = refreshed.state().isTerminal() || cancelResult.terminal();
                    return new RunCommandResult(
                            refreshed.sessionId(),
                            refreshed.runId(),
                            normalizedType,
                            true,
                            reportedState,
                            cancelResult.newlyRequested(),
                            terminal);
                }
                default -> throw JaException.invalidArgument("Unsupported command type: " + type);
            }
        }
    }

    /**
     * Requests a safe-boundary pause for an owned run while reserving its runtime generation to
     * avoid hot-swap races.
     */
    public RunCommandResult pauseRun(
            String sessionId,
            String runId,
            String reason,
            DemoOperatorContext operator) {
        try (GenerationReservation reservation = reserveGeneration()) {
            return pauseRunOn(reservation.generation().runtime(), sessionId, runId, reason, operator);
        }
    }

    /** Executes pause against a caller-reserved runtime generation (avoids double reservation). */
    private RunCommandResult pauseRunOn(
            AgentRuntime runtime,
            String sessionId,
            String runId,
            String reason,
            DemoOperatorContext operator) {
        StoredRun stored = requireRunOn(runtime, sessionId, runId, operator);
        AgentSession session = sessionOn(runtime, stored.sessionKey());
        String pauseReason = reason == null || reason.isBlank()
                ? "Paused by operator " + operator.identity()
                : reason.trim();
        RunCommandAck ack = session.pause(stored.runId(), operator.identity(), pauseReason);
        StoredRun refreshed = store.findRun(stored.key()).orElse(stored);
        String reportedState = effectiveRunState(refreshed);
        boolean terminal = refreshed.state().isTerminal();
        return new RunCommandResult(
                refreshed.sessionId(),
                refreshed.runId(),
                "PAUSE",
                true,
                reportedState,
                !ack.duplicate(),
                terminal);
    }

    /**
     * Resumes a paused owned run (or records a durable resume intent) and returns the observed state.
     */
    public RunCommandResult resumeRun(
            String sessionId,
            String runId,
            String reason,
            DemoOperatorContext operator) {
        try (GenerationReservation reservation = reserveGeneration()) {
            return resumeRunOn(reservation.generation().runtime(), sessionId, runId, reason, operator);
        }
    }

    /** Executes resume against a caller-reserved runtime generation (avoids double reservation). */
    private RunCommandResult resumeRunOn(
            AgentRuntime runtime,
            String sessionId,
            String runId,
            String reason,
            DemoOperatorContext operator) {
        StoredRun stored = requireRunOn(runtime, sessionId, runId, operator);
        AgentSession session = sessionOn(runtime, stored.sessionKey());
        String resumeReason = reason == null || reason.isBlank()
                ? "Resumed by operator " + operator.identity()
                : reason.trim();
        RunCommandAck ack = session.resume(stored.runId(), operator.identity(), resumeReason);
        StoredRun refreshed = store.findRun(stored.key()).orElse(stored);
        String reportedState = effectiveRunState(refreshed);
        boolean terminal = refreshed.state().isTerminal();
        return new RunCommandResult(
                refreshed.sessionId(),
                refreshed.runId(),
                "RESUME",
                true,
                reportedState,
                !ack.duplicate(),
                terminal);
    }

    /**
     * Submits one typed suspension answer (approval or user input) using default empty external fields.
     */
    public SuspensionSubmitResult submitSuspensionItem(
            String sessionId,
            String runId,
            String itemId,
            String batchId,
            long expectedRevision,
            String operationKey,
            String decision,
            String reason,
            Map<String, Object> values,
            DemoOperatorContext operator) {
        return submitSuspensionItem(
                sessionId,
                runId,
                itemId,
                batchId,
                expectedRevision,
                operationKey,
                decision,
                reason,
                values,
                null,
                null,
                null,
                operator);
    }

    /**
     * Submits one typed suspension answer while reserving its runtime generation through the
     * durable transition that may resume execution; forged {@code CHILD_WAIT} items remain rejected.
     */
    public SuspensionSubmitResult submitSuspensionItem(
            String sessionId,
            String runId,
            String itemId,
            String batchId,
            long expectedRevision,
            String operationKey,
            String decision,
            String reason,
            Map<String, Object> values,
            String externalContent,
            Boolean externalIsError,
            Map<String, Object> externalDetails,
            DemoOperatorContext operator) {
        try (GenerationReservation reservation = reserveGeneration()) {
            StoredRun stored = requireRun(sessionId, runId, operator);
            AgentSession session = sessionOn(reservation.generation().runtime(), stored.sessionKey());
            String normalizedBatchId = batchId == null || batchId.isBlank()
                    ? null
                    : requireId(batchId, "batchId");
            // Explicit lookup keeps operation-key retries replayable after a batch becomes READY.
            SuspensionBatch batch = normalizedBatchId != null
                    ? store.findBatch(stored.key(), normalizedBatchId)
                            .orElseThrow(() -> JaException.suspensionConflict(
                                    "Suspension batch not found for run: " + runId))
                    : store.findOpen(stored.key())
                            .orElseThrow(() -> JaException.suspensionConflict(
                                    "No open suspension batch for run: " + runId));
            if (normalizedBatchId != null && !batch.batchId().equals(normalizedBatchId)) {
                throw JaException.suspensionConflict("Suspension batchId mismatch");
            }
            SuspensionItem item = batch.items().stream()
                    .filter(candidate -> candidate.itemId().equals(itemId))
                    .findFirst()
                    .orElseThrow(() -> new DemoNotFoundException("Suspension item not found: " + itemId));
            if (item.kind() == SuspensionKind.CHILD_WAIT) {
                throw JaException.executionRejected(
                        "External callers cannot resolve CHILD_WAIT suspension items");
            }
            SuspensionAnswer answer = switch (item.kind()) {
                case APPROVAL -> {
                    if (decision == null || decision.isBlank()) {
                        throw JaException.invalidArgument("decision (APPROVE or DENY) is required");
                    }
                    String normalized = decision.trim().toUpperCase(Locale.ROOT);
                    boolean approved = switch (normalized) {
                        case "APPROVE" -> true;
                        case "DENY" -> false;
                        default -> throw JaException.invalidArgument("decision must be APPROVE or DENY");
                    };
                    yield new ApprovalAnswer(approved, reason);
                }
                case USER_INPUT -> {
                    if (values == null) {
                        throw JaException.invalidArgument("values object is required for USER_INPUT");
                    }
                    yield new InputSubmission(toJsonObject(values));
                }
                case EXTERNAL_CALL -> {
                    String content = externalContent != null
                            ? externalContent
                            : serializeJson(values == null ? Map.of() : values);
                    JsonObject details = externalDetails == null ? null : toJsonObject(externalDetails);
                    ToolResult toolResult = ToolResult.of(
                            List.of(TextContent.of(content)),
                            details,
                            Boolean.TRUE.equals(externalIsError));
                    yield new ExternalCallAnswer(toolResult);
                }
                case CHILD_WAIT -> throw JaException.executionRejected(
                        "External callers cannot resolve CHILD_WAIT suspension items");
            };
            SuspensionSubmission submission = new SuspensionSubmission(
                    itemId, expectedRevision, requireId(operationKey, "operationKey"), operator.identity(), answer);
            return session.submitSuspension(runId, batch.batchId(), submission);
        }
    }


    /** Lists all child runs belonging to an already-loaded parent run. */
    public List<StoredRun> listChildren(StoredRun parent) {
        Objects.requireNonNull(parent, "parent");
        return store.findChildren(parent.key());
    }

    /** Lists all child runs belonging to an owned parent run. */
    public List<StoredRun> listChildren(
            String sessionId, String runId, DemoOperatorContext operator) {
        return listChildren(requireRun(sessionId, runId, operator));
    }

    /** Lists all child runs spawned under an already-loaded list of session runs. */
    public List<StoredRun> listSessionChildren(List<StoredRun> sessionRuns) {
        if (sessionRuns == null || sessionRuns.isEmpty()) {
            return List.of();
        }
        List<StoredRun> children = new ArrayList<>();
        for (StoredRun run : sessionRuns) {
            children.addAll(store.findChildren(run.key()));
        }
        return List.copyOf(children);
    }

    /** Lists all child runs spawned under any run in an owned session. */
    public List<StoredRun> listSessionChildren(String sessionId, DemoOperatorContext operator) {
        AgentSession session = session(sessionId, operator);
        return listSessionChildren(store.listRuns(session.key()));
    }

    /**
     * Resolves both meaningful task-derived titles and fallback plain-text summaries for child runs
     * while reading each child session tree at most once.
     */
    public Map<String, ChildProjection> childRunProjections(List<StoredRun> children) {
        if (children == null || children.isEmpty()) {
            return Map.of();
        }
        Map<String, ChildProjection> result = new LinkedHashMap<>();
        for (StoredRun child : children) {
            result.put(child.runId(), childRunProjection(child));
        }
        return result;
    }

    /** Resolves title and fallback summary for one child run from a single tree read. */
    public ChildProjection childRunProjection(StoredRun child) {
        if (child == null) {
            return new ChildProjection(null, null);
        }
        boolean needsSummary = child.terminalResultJson() == null
                || child.terminalResultJson().fields().isEmpty();
        String finalEntryId = needsSummary ? child.finalEntryId() : null;
        String title = null;
        String summary = null;
        try {
            SessionTree tree = store.readTree(child.sessionKey());
            for (io.github.kongweiguang.ja.agent.session.SessionEntry entry : tree.activePath()) {
                if (isUserMessageEntry(entry)) {
                    String raw = extractEntryText(entry);
                    if (!raw.isBlank()) {
                        title = normalizeChildTitle(raw);
                        break;
                    }
                }
            }
            if (finalEntryId != null && !finalEntryId.isBlank()) {
                summary = tree.findEntry(finalEntryId)
                        .map(DemoRuntimeManager::extractEntryText)
                        .filter(text -> !text.isBlank())
                        .orElse(null);
            }
        } catch (RuntimeException error) {
            LOGGER.debug("Unable to read child tree {} for run {}: {}",
                    child.sessionId(), child.runId(), error.getClass().getSimpleName());
        }
        if (title == null || title.isBlank()) {
            title = profileDisplayName(child.profile().profileId());
        }
        return new ChildProjection(title, summary);
    }

    /**
     * Resolves bounded plain-text summaries for child runs lacking structured {@code
     * terminalResultJson} by reading their child session's {@code finalEntryId} message text.
     */
    public Map<String, String> childRunSummaries(List<StoredRun> children) {
        if (children == null || children.isEmpty()) {
            return Map.of();
        }
        Map<String, String> summaries = new LinkedHashMap<>();
        childRunProjections(children).forEach((runId, projection) -> {
            if (projection.summary() != null) {
                summaries.put(runId, projection.summary());
            }
        });
        return summaries;
    }

    /**
     * Extracts the fallback plain-text conclusion for one plain-text child run from its {@code
     * finalEntryId} entry without failing projection when a child session is absent.
     */
    public String childRunSummary(StoredRun child) {
        return childRunProjection(child).summary();
    }

    /**
     * Returns whether an effective run state can still accept run-bound steering or follow-up.
     *
     * <p>Cancellation intent is projected before this check so a live lease cannot make a
     * cancelled run appear commandable.
     */
    static boolean isEligibleRunCommandTarget(StoredRun stored) {
        if (stored == null) {
            return false;
        }
        String state = effectiveRunState(stored);
        return state.equals(RunState.ACCEPTED.name())
                || state.equals(RunState.RUNNING.name());
    }

    /**
     * Dispatches by run identity under the final Ja queue boundary and caches accepted retries,
     * preventing a command that loses the race from being redirected to a later session run.
     */
    private RunCommandResult dispatchActiveRunCommand(
            StoredRun stored,
            AgentSession session,
            String normalizedType,
            String text,
            String operationKey) {
        String commandText = requireText(text, "text", 20_000);
        String opKey = normalizeOperationKey(operationKey);
        Object guard = sessionCommandLocks.computeIfAbsent(
                stored.sessionKey(), ignored -> new Object());
        synchronized (guard) {
            CommandIdempotencyKey idempotencyKey = opKey == null
                    ? null
                    : new CommandIdempotencyKey(stored.sessionKey(), stored.runId(), normalizedType, opKey);
            String fingerprint = idempotencyKey == null ? null : sha256Hex(commandText);
            if (idempotencyKey != null) {
                CommandIdempotencyEntry existing = commandIdempotencyCache.get(idempotencyKey);
                if (existing != null) {
                    if (!existing.textFingerprint().equals(fingerprint)) {
                        throw new SessionConflictException(
                                stored.sessionId(),
                                "Operation key '" + opKey
                                        + "' was already used with different " + normalizedType + " text");
                    }
                    return existing.result();
                }
            }
            StoredRun latest = store.findRun(stored.key()).orElse(stored);
            SessionSnapshot snapshot = store.find(stored.sessionKey())
                    .orElseThrow(() -> new DemoNotFoundException("Session not found: " + stored.sessionId()));
            if (!isEligibleRunCommandTarget(latest)
                    || !stored.runId().equals(snapshot.activeRunId())) {
                throw new SessionConflictException(
                        stored.sessionId(),
                        "Run '" + stored.runId() + "' is no longer the active run for session '"
                                + stored.sessionId() + "'");
            }
            UserMessage message = UserMessage.text(commandText);
            if ("STEER".equals(normalizedType)) {
                session.steer(stored.runId(), message);
            } else {
                session.followUp(stored.runId(), message);
            }
            StoredRun refreshed = store.findRun(stored.key()).orElse(latest);
            RunCommandResult result = new RunCommandResult(
                    refreshed.sessionId(),
                    refreshed.runId(),
                    normalizedType,
                    true,
                    effectiveRunState(refreshed),
                    null,
                    null);
            if (idempotencyKey != null) {
                commandIdempotencyCache.put(
                        idempotencyKey, new CommandIdempotencyEntry(fingerprint, result));
            }
            return result;
        }
    }

    /**
     * Returns effective structured-output metadata, replaying the journal once per terminal
     * revision while leaving active revisions uncached because their metadata can still change.
     */
    public StructuredOutputMeta structuredOutputMetadata(StoredRun stored) {
        if (stored == null || stored.outputContractId() == null) {
            return new StructuredOutputMeta(null, 0);
        }
        if (stored.state().isTerminal()) {
            String key = stored.key() + "@" + stored.revision();
            return outputMetadataCache.getOrComputeIfCacheable(
                    key, () -> loadStructuredOutputMetadata(stored));
        }
        return loadStructuredOutputMetadata(stored).value();
    }

    /** Loads structured-output metadata and marks results incomplete when a durable read fails. */
    private OutputMetadataCache.CacheableMeta loadStructuredOutputMetadata(StoredRun stored) {
        JournalOutputMeta journalMeta = readStructuredOutputFromJournal(stored.key());
        String recordedStrategy = effectiveOutputStrategies.get(stored.key());
        String fallbackStrategy = DemoOutputContracts.find(stored.outputContractId())
                .map(reg -> reg.contract().strategy().name())
                .orElse(null);
        String strategy;
        if (journalMeta.strategyUsed() != null) {
            strategy = journalMeta.strategyUsed();
        } else if (recordedStrategy != null && !recordedStrategy.isBlank()) {
            strategy = recordedStrategy;
        } else {
            strategy = fallbackStrategy != null ? fallbackStrategy : "AUTO";
        }
        boolean complete = journalMeta.complete();
        int checkpointAttempts = 0;
        try {
            checkpointAttempts = store.findCheckpoint(stored.key())
                    .map(checkpoint -> checkpoint.output().correctionAttempts())
                    .orElse(0);
        } catch (RuntimeException error) {
            LOGGER.debug("Unable to read checkpoint metadata for run {}: {}",
                    stored.runId(), error.getClass().getSimpleName());
            complete = false;
        }
        int correctionAttempts = Math.max(checkpointAttempts, journalMeta.correctionAttempts());
        return new OutputMetadataCache.CacheableMeta(
                new StructuredOutputMeta(strategy, correctionAttempts), complete);
    }

    /** Reads durable structured-output correction counts and optional strategy metadata from journal events. */
    private JournalOutputMeta readStructuredOutputFromJournal(RunKey runKey) {
        long cursor = 0L;
        int eventCount = 0;
        int maxAttempt = 0;
        String strategyUsed = null;
        boolean complete = true;
        final int pageSize = 200;
        try {
            while (true) {
                List<JournalEvent> page = store.readAfter(runKey, cursor, pageSize);
                if (page == null || page.isEmpty()) {
                    break;
                }
                long nextCursor = cursor;
                for (JournalEvent event : page) {
                    if (event == null) {
                        continue;
                    }
                    if (event.cursor() > nextCursor) {
                        nextCursor = event.cursor();
                    }
                    if ("output.correction_requested".equals(event.eventType())) {
                        eventCount++;
                        Integer attempt = event.payload().getInt("attempt");
                        if (attempt != null && attempt > maxAttempt) {
                            maxAttempt = attempt;
                        }
                    }
                    String eventStrategy = event.payload().getString("strategyUsed");
                    if (eventStrategy == null || eventStrategy.isBlank()) {
                        eventStrategy = event.payload().getString("outputStrategy");
                    }
                    if (eventStrategy != null && !eventStrategy.isBlank()) {
                        strategyUsed = eventStrategy.trim().toUpperCase(Locale.ROOT);
                    }
                }
                if (nextCursor <= cursor || page.size() < pageSize) {
                    break;
                }
                cursor = nextCursor;
            }
        } catch (RuntimeException error) {
            LOGGER.debug("Unable to read journal metadata for run {}: {}",
                    runKey.runId(), error.getClass().getSimpleName());
            complete = false;
        }
        return new JournalOutputMeta(strategyUsed, Math.max(eventCount, maxAttempt), complete);
    }

    private record JournalOutputMeta(String strategyUsed, int correctionAttempts, boolean complete) {
    }

    /** Returns the human-readable display name for a registered profile ID. */
    private String profileDisplayName(String profileId) {
        if (profileId == null || profileId.isBlank()) {
            return "子任务";
        }
        return currentRuntime().findProfile(profileId)
                .map(RunProfile::displayName)
                .orElse(profileId);
    }

    /** Returns whether a session entry represents a user prompt message. */
    private static boolean isUserMessageEntry(
            io.github.kongweiguang.ja.agent.session.SessionEntry entry) {
        return entry != null
                && entry.type() == EntryType.MESSAGE
                && entry.payload() instanceof JsonObject payload
                && ("user".equals(payload.getString("type"))
                        || "user".equals(payload.getString("role")));
    }

    /** Collapses whitespace and bounds a child task prompt into a concise card title. */
    private static String normalizeChildTitle(String raw) {
        String singleLine = raw.replaceAll("\\s+", " ").strip();
        if (singleLine.codePointCount(0, singleLine.length()) <= MAX_CHILD_TITLE_CODE_POINTS) {
            return singleLine;
        }
        return singleLine.substring(0, singleLine.offsetByCodePoints(0, MAX_CHILD_TITLE_CODE_POINTS)) + "…";
    }

    /** Returns visible text stored inside a session message entry payload. */
    private static String extractEntryText(io.github.kongweiguang.ja.agent.session.SessionEntry entry) {
        if (entry == null || entry.type() != EntryType.MESSAGE
                || !(entry.payload() instanceof JsonObject payload)) {
            return "";
        }
        if (payload.get("content") instanceof io.github.kongweiguang.ja.ai.json.JsonArray array) {
            StringBuilder text = new StringBuilder();
            for (io.github.kongweiguang.ja.ai.json.JsonValue blockValue : array.values()) {
                if (blockValue instanceof JsonObject block
                        && "text".equals(block.getString("type"))) {
                    String chunk = block.getString("text");
                    if (chunk != null) {
                        text.append(chunk);
                    }
                }
            }
            return text.toString().strip();
        }
        String content = payload.getString("content");
        return content == null ? "" : content.strip();
    }

    /**
     * Returns whether the stored state is one Ja permits as a delegation parent and carries no
     * cancellation intent; outcome-unknown runs stay ineligible until explicitly resolved.
     */
    static boolean isEligibleDelegationParent(StoredRun stored) {
        if (stored == null || stored.isCancelRequested()) {
            return false;
        }
        return switch (stored.state()) {
            case COMPLETED, SUSPENDED, RUNNING, ACCEPTED -> true;
            default -> false;
        };
    }

    /** Checks whether {@code parent} can spawn a child using Ja's state and configured depth limits. */
    public Optional<String> childSpawnEligibilityError(StoredRun parent) {
        if (parent == null) {
            return Optional.of("Parent run is required");
        }
        if (!isEligibleDelegationParent(parent)) {
            return Optional.of("Parent run " + parent.runId() + " is not eligible for delegation (state="
                    + effectiveRunState(parent) + ")");
        }
        SubRunPolicy policy = parent.profile().subRunPolicy();
        int childDepth = parent.subrunDepth() + 1;
        if (policy == null || childDepth > policy.maxDepth()) {
            return Optional.of("Parent run cannot spawn child runs under its sub-run depth policy: "
                    + parent.runId());
        }
        long activeChildren = store.findChildren(parent.key()).stream()
                .filter(child -> !child.state().isTerminal())
                .count();
        if (activeChildren >= policy.maxConcurrentChildren()) {
            return Optional.of("Parent run reached max concurrent children limit: " + parent.runId());
        }
        return Optional.empty();
    }

    /** Selects the newest run in {@code runs} eligible for manual child-run delegation. */
    public Optional<String> eligibleParentRunId(List<StoredRun> runs) {
        if (runs == null || runs.isEmpty()) {
            return Optional.empty();
        }
        for (int index = runs.size() - 1; index >= 0; index--) {
            StoredRun candidate = runs.get(index);
            if (childSpawnEligibilityError(candidate).isEmpty()) {
                return Optional.of(candidate.runId());
            }
        }
        return Optional.empty();
    }

    /** Resolves the profile inherited when spawning a child without an explicit {@code profileId}. */
    public String defaultChildProfileId(List<StoredRun> runs, String eligibleParentRunId) {
        if (eligibleParentRunId != null && runs != null) {
            for (StoredRun run : runs) {
                if (eligibleParentRunId.equals(run.runId())) {
                    return run.profile().profileId();
                }
            }
        }
        return currentRuntime().defaultProfileId();
    }

    /** Returns the user-facing reason child delegation is unavailable, or {@code null} if allowed. */
    public String childDelegationDisabledReason(List<StoredRun> runs, String eligibleParentRunId) {
        if (eligibleParentRunId != null) {
            return null;
        }
        if (runs == null || runs.isEmpty()) {
            return "当前会话尚未开始运行，请先发起一轮对话后再委派子任务";
        }
        return childSpawnEligibilityError(runs.getLast())
                .orElse("当前没有可委派子任务的父运行");
    }

    /**
     * Admits an isolated child while reserving the runtime generation through Ja's spawn boundary.
     */
    public StoredRun spawnChild(
            String sessionId,
            String parentRunId,
            String task,
            String profileId,
            String backgroundSummary,
            boolean inheritContext,
            String outputContractId,
            DemoOperatorContext operator) {
        try (GenerationReservation reservation = reserveGeneration()) {
            StoredRun parent = requireRun(sessionId, parentRunId, operator);
            if (!isEligibleDelegationParent(parent)) {
                throw new SessionConflictException(
                        parent.sessionId(), childSpawnEligibilityError(parent).orElse("Parent run is ineligible"));
            }
            childSpawnEligibilityError(parent).ifPresent(message -> {
                throw JaException.invalidArgument(message);
            });
            AgentRuntime runtime = reservation.generation().runtime();
            AgentSession session = sessionOn(runtime, parent.sessionKey());
            String resolvedProfile = profileId == null || profileId.isBlank()
                    ? parent.profile().profileId()
                    : profileId.trim();
            if (runtime.findProfile(resolvedProfile).isEmpty()) {
                throw JaException.invalidArgument("Unknown profileId: " + resolvedProfile);
            }
            OutputContract<?> contract = null;
            if (outputContractId != null && !outputContractId.isBlank()) {
                contract = DemoOutputContracts.find(outputContractId.trim())
                        .orElseThrow(() -> JaException.invalidArgument(
                                "Unsupported outputContractId: " + outputContractId))
                        .contract();
            }
            ChildRunHandle<?> handle = spawnTypedChild(
                    session,
                    parentRunId,
                    resolvedProfile,
                    requireText(task, "task", 20_000),
                    backgroundSummary,
                    inheritContext,
                    contract);
            return store.findRun(handle.childRunKey())
                    .orElseThrow(() -> new IllegalStateException("Spawned child run missing from store"));
        }
    }

    /** Bridges nullable wildcard {@link OutputContract} into {@link AgentSession#spawnChild}. */
    @SuppressWarnings({"unchecked", "rawtypes"})
    private static ChildRunHandle<?> spawnTypedChild(
            AgentSession session,
            String parentRunId,
            String profileId,
            String task,
            String backgroundSummary,
            boolean inheritContext,
            OutputContract<?> contract) {
        ChildRunRequest request = new ChildRunRequest<>(
                profileId, UserMessage.text(task), backgroundSummary, inheritContext, contract);
        return session.spawnChild(parentRunId, request);
    }

    /**
     * Performs a bounded wait across selected (or all) child runs of an owned parent run while
     * holding a generation reservation so hot-swaps cannot close the runtime mid-wait.
     */
    public ChildWaitResult waitChildren(
            String sessionId,
            String parentRunId,
            List<String> childRunIds,
            boolean requireAll,
            int timeoutSeconds,
            DemoOperatorContext operator) {
        try (GenerationReservation reservation = reserveGeneration()) {
            AgentRuntime runtime = reservation.generation().runtime();
            StoredRun parent = requireRunOn(runtime, sessionId, parentRunId, operator);
            AgentSession session = sessionOn(runtime, parent.sessionKey());
            List<StoredRun> knownChildren = store.findChildren(parent.key());
            Set<RunKey> targetKeys = new LinkedHashSet<>();
            if (childRunIds == null || childRunIds.isEmpty()) {
                knownChildren.forEach(child -> targetKeys.add(child.key()));
            } else {
                Map<String, StoredRun> knownById = new LinkedHashMap<>();
                for (StoredRun child : knownChildren) {
                    knownById.put(child.runId(), child);
                }
                for (String childId : childRunIds) {
                    if (childId == null || childId.isBlank()) {
                        throw JaException.invalidArgument("childRunId cannot be blank");
                    }
                    String normalizedChildId = childId.trim();
                    StoredRun match = knownById.get(normalizedChildId);
                    if (match == null) {
                        throw JaException.invalidArgument(
                                "Child run '" + normalizedChildId
                                        + "' does not exist under parent run '" + parentRunId + "'");
                    }
                    targetKeys.add(match.key());
                }
            }
            int boundedSeconds = Math.max(1, Math.min(timeoutSeconds <= 0 ? 15 : timeoutSeconds, 120));
            if (targetKeys.isEmpty()) {
                return new ChildWaitResult(List.of(), false);
            }
            return session.waitForChildren(
                    parentRunId, List.copyOf(targetKeys), requireAll, Duration.ofSeconds(boundedSeconds));
        }
    }

    /**
     * Requests cooperative and durable cancellation for one owned child run via
     * {@link io.github.kongweiguang.ja.agent.subrun.SubRunExecutor#cancelChild}, preserving the
     * truthful distinction between {@code CANCEL_REQUESTED} and terminal {@code CANCELLED}.
     */
    public CancelChildResult cancelChild(
            String sessionId,
            String parentRunId,
            String childRunId,
            String reason,
            DemoOperatorContext operator) {
        StoredRun parent = requireRun(sessionId, parentRunId, operator);
        StoredRun child = store.findChildren(parent.key()).stream()
                .filter(candidate -> candidate.runId().equals(childRunId))
                .findFirst()
                .orElseThrow(() -> new DemoNotFoundException("Child run not found: " + childRunId));
        String cancelReason = reason == null || reason.isBlank()
                ? "Cancelled by operator " + operator.identity()
                : reason.trim();
        String cancelOpKey = "cancel-child:" + child.runId() + ":" + UUID.randomUUID();
        CancelResult cancelResult = session(parent.sessionKey()).cancelChild(
                parent.runId(),
                child.runId(),
                new CancelRequest(child.key(), cancelOpKey, operator.identity(), cancelReason));
        StoredRun refreshedChild = store.findRun(child.key()).orElse(child);
        String reportedState = effectiveRunState(refreshedChild);
        boolean terminal = refreshedChild.state().isTerminal() || cancelResult.terminal();
        return new CancelChildResult(
                cancelResult.runKey().runId(),
                reportedState,
                RunState.CANCELLED.name().equals(reportedState),
                cancelResult.newlyRequested(),
                terminal);
    }

    /** Lists all {@code OUTCOME_UNKNOWN} intents for an already-loaded run paired with ledger vouchers. */
    public List<UnknownOutcomeDetail> listUnknownOutcomes(StoredRun stored) {
        Objects.requireNonNull(stored, "stored");
        List<UnknownOutcomeDetail> details = new ArrayList<>();
        for (ToolIntent intent : store.findAllIntents(stored.key())) {
            if (intent.state() != ToolIntentState.OUTCOME_UNKNOWN) {
                continue;
            }
            DemoRefundLedger.RefundRecord ledgerRecord = "refund_order".equals(intent.toolName())
                    ? refundLedger.findByExecutionKey(stored.sessionKey(), intent.executionKey()).orElse(null)
                    : null;
            String hint = ledgerRecord != null
                    ? "已在 DemoRefundLedger 找到唯一退款凭证 " + ledgerRecord.refundId()
                            + "，建议执行 CONFIRM_SUCCEEDED 以避免重复退款。"
                    : "未在业务台账找到已提交记录，请人工核实外部系统后选择 CONFIRM_FAILED 或 AUTHORIZE_RETRY。";
            details.add(new UnknownOutcomeDetail(intent, stored.revision(), ledgerRecord, hint));
        }
        return List.copyOf(details);
    }

    /** Lists all {@code OUTCOME_UNKNOWN} intents for an owned run paired with real ledger vouchers. */
    public List<UnknownOutcomeDetail> listUnknownOutcomes(
            String sessionId, String runId, DemoOperatorContext operator) {
        return listUnknownOutcomes(requireRun(sessionId, runId, operator));
    }

    /**
     * Resolves one unknown tool outcome while holding a generation reservation across reconciliation
     * and the Ja store commit, so the run cannot resume on a generation being switched out.
     */
    public StoredRun resolveUnknownOutcome(
            String sessionId,
            String runId,
            String intentId,
            String batchId,
            int callIndex,
            long expectedRevision,
            OutcomeDisposition disposition,
            String reason,
            String operationKey,
            String confirmedResultText,
            DemoOperatorContext operator) {
        try (GenerationReservation reservation = reserveGeneration()) {
            StoredRun stored = requireRun(sessionId, runId, operator);
            ToolIntent target = store.findIntents(stored.key(), batchId).stream()
                    .filter(intent -> intent.callIndex() == callIndex)
                    .findFirst()
                    .orElseThrow(() -> new DemoNotFoundException("Tool intent not found: " + intentId));
            if (!target.intentId().equals(intentId)) {
                throw JaException.invalidArgument("intentId does not match batchId and callIndex");
            }
            ToolResult confirmedResult = null;
            if (disposition == OutcomeDisposition.CONFIRM_SUCCEEDED) {
                DemoRefundLedger.RefundRecord ledgerRecord = "refund_order".equals(target.toolName())
                        ? refundLedger.findByExecutionKey(stored.sessionKey(), target.executionKey()).orElse(null)
                        : null;
                String resultText = confirmedResultText;
                if ((resultText == null || resultText.isBlank()) && ledgerRecord != null) {
                    Map<String, Object> payload = new LinkedHashMap<>();
                    payload.put("status", "REFUNDED");
                    payload.put("refundId", ledgerRecord.refundId());
                    payload.put("orderId", ledgerRecord.orderId());
                    payload.put("amount", ledgerRecord.amount().toPlainString());
                    payload.put("refundMethod", ledgerRecord.refundMethod());
                    payload.put("executionKey", ledgerRecord.executionKey());
                    payload.put("reconciled", true);
                    resultText = serializeJson(payload);
                }
                if (resultText == null || resultText.isBlank()) {
                    resultText = "Confirmed succeeded by operator " + operator.identity();
                }
                confirmedResult = ToolResult.text(resultText);
            } else if (disposition == OutcomeDisposition.CONFIRM_FAILED) {
                String errorText = confirmedResultText == null || confirmedResultText.isBlank()
                        ? "Confirmed failed by operator " + operator.identity() + ": " + reason
                        : confirmedResultText;
                confirmedResult = ToolResult.error(errorText);
            }
            OutcomeResolutionRequest resolutionRequest = new OutcomeResolutionRequest(
                    stored.key(),
                    batchId,
                    callIndex,
                    expectedRevision,
                    disposition,
                    operator.identity(),
                    requireText(reason, "reason", 500),
                    requireId(operationKey, "operationKey"),
                    confirmedResult);
            AgentSession session = sessionOn(reservation.generation().runtime(), stored.sessionKey());
            CommitResult committed = session.resolveUnknownOutcome(resolutionRequest);
            backendTools.clearOutcomeUnknownDrill(stored.key());
            return committed.run();
        }
    }


    /** Returns the latest durable run in a session, if any. */
    public Optional<StoredRun> latestRun(SessionKey sessionKey) {
        List<StoredRun> runs = store.listRuns(sessionKey);
        return runs.isEmpty() ? Optional.empty() : Optional.of(runs.getLast());
    }

    /**
     * Measures planner-calibrated context usage and active/compacted message counts for an owned
     * session so both {@code /context} and {@code RunSnapshotView} share one calculation.
     */
    public ContextUsageSnapshot contextUsageSnapshot(
            String sessionId, DemoOperatorContext operator) {
        AgentSession session = session(sessionId, operator);
        SessionReadView readView = session.readActive();
        SessionTree tree = session.readTree();
        int activeMessageCount = (int) readView.activeEntries().stream()
                .filter(entry -> entry.type() == EntryType.MESSAGE)
                .count();
        int totalPathMessageCount = (int) tree.activePath().stream()
                .filter(entry -> entry.type() == EntryType.MESSAGE)
                .count();
        int compactedMessageCount = Math.max(0, totalPathMessageCount - activeMessageCount);
        return new ContextUsageSnapshot(
                session.contextUsage(), currentConfig(), activeMessageCount, compactedMessageCount);
    }

    /**
     * Gracefully drains and closes the active runtime generation outside {@code lifecycleLock}
     * while rejecting future requests.
     */
    @Override
    public void close() {
        Generation active;
        synchronized (lifecycleLock) {
            if (closed) {
                return;
            }
            closed = true;
            active = currentGeneration.get();
            if (active != null) {
                active.beginSwitch();
            }
        }
        if (active != null) {
            drainAndCloseRuntime(active.runtime(), "shutdown");
        }
    }

    /** Performs two-phase graceful drain before closing a replaced or shutting-down runtime. */
    private static void drainAndCloseRuntime(AgentRuntime runtime, String reason) {
        if (runtime == null) {
            return;
        }
        try {
            DrainResult drained = runtime.drain(DRAIN_TIMEOUT);
            if (!drained.drained()) {
                LOGGER.warn(
                        "Runtime drain timed out during {}: activeRuns={} remainingTools={} elapsedMs={}",
                        reason, drained.activeRuns(), drained.remainingTools(),
                        drained.elapsed().toMillis());
            }
        } catch (RuntimeException error) {
            LOGGER.warn("Failed draining runtime generation during {}: {}",
                    reason, error.getClass().getSimpleName());
        }
        try {
            runtime.close();
        } catch (RuntimeException error) {
            LOGGER.warn("Failed closing runtime generation during {}: {}",
                    reason, error.getClass().getSimpleName());
        }
    }

    /**
     * Returns a deterministic USD {@link CostEstimator} covering all demo and live routes so
     * profiles declaring {@code maxCost} satisfy strict {@link CostPolicy#REQUIRE_PRICING}.
     */
    public static CostEstimator demoCostEstimator() {
        return (model, usage) -> {
            if (model == null || usage == null) {
                return Optional.empty();
            }
            boolean simulated = RuntimeConfig.DEMO_API.equalsIgnoreCase(model.api())
                    || "mock".equalsIgnoreCase(model.api())
                    || "demo".equalsIgnoreCase(model.provider());
            BigDecimal inputRate = simulated
                    ? DEMO_INPUT_RATE_PER_MILLION
                    : LIVE_INPUT_RATE_PER_MILLION;
            BigDecimal outputRate = simulated
                    ? DEMO_OUTPUT_RATE_PER_MILLION
                    : LIVE_OUTPUT_RATE_PER_MILLION;
            long inputTokens = Math.max(0L, usage.inputTokens());
            long cacheReadTokens = Math.max(0L, usage.cacheReadTokens());
            long cacheWriteTokens = Math.max(0L, usage.cacheWriteTokens());
            long outputTokens = Math.max(0L, usage.outputTokens());
            long reasoningTokens = Math.max(0L, usage.reasoningTokens());
            BigDecimal inputCost = BigDecimal.valueOf(inputTokens)
                    .add(BigDecimal.valueOf(cacheWriteTokens))
                    .add(BigDecimal.valueOf(cacheReadTokens).multiply(CACHE_READ_WEIGHT))
                    .multiply(inputRate);
            BigDecimal outputCost = BigDecimal.valueOf(outputTokens)
                    .add(BigDecimal.valueOf(reasoningTokens))
                    .multiply(outputRate);
            BigDecimal total = inputCost.add(outputCost)
                    .divide(ONE_MILLION, 6, RoundingMode.CEILING);
            return Optional.of(new MoneyAmount(total, "USD"));
        };
    }

    /** Builds a provider registry bound to a single generation's route-scoped credentials. */
    private ProviderRegistry buildProviderRegistry(
            DemoCredentialResolver.RouteScopedCredentials credentials) {
        ProviderRegistry registry = ProviderRegistry.createDefault(
                httpTransport, new io.github.kongweiguang.ja.ai.json.JacksonJsonCodec(),
                credentials, retryPolicy);
        modelProviders.orderedStream().forEach(registry::register);
        return registry;
    }

    /** Constructs one immutable Ja 1.0 {@link AgentRuntime} generation sharing persistent ports. */
    private AgentRuntime buildRuntime(
            ResolvedRoute route,
            DemoCredentialResolver.RouteScopedCredentials credentials,
            ProviderRegistry registry) {
        RuntimeConfig config = route.config();
        ModelRef primaryModel = RuntimeRouteFactory.modelRef(route, demoProperties);
        ContextPolicy contextPolicy = contextPolicy(config);
        SummaryGenerator summaryGenerator = summaryGenerator(config, registry, primaryModel, contextPolicy);
        DefaultTokenEstimator tokenEstimator = new DefaultTokenEstimator();
        DefaultCompactionStrategy compactionStrategy = new DefaultCompactionStrategy(tokenEstimator, summaryGenerator);
        ApprovalPolicy approvalPolicy = new ApprovalPolicy(
                Duration.ofHours(24),
                APPROVAL_ARGUMENT_PROJECTOR,
                "v1",
                Map.of(),
                Set.of("refund_order"));
        SubRunPolicy subRunPolicy = new SubRunPolicy(2, 4, false, Set.of(), true);
        ToolExecutionPolicy toolExecutionPolicy = toolExecutionPolicy(config);

        AgentRuntime.Builder builder = AgentRuntime.builder()
                .model(primaryModel)
                .providerRegistry(registry)
                .credentialResolver(credentials)
                .systemPrompt(config.systemPrompt())
                .store(store)
                .liveEventChannel(liveEventChannel)
                .eventDelivery(eventDelivery)
                .streamEpoch(eventDelivery.streamEpoch())
                .compaction(contextPolicy, compactionStrategy)
                .tokenEstimator(tokenEstimator)
                .approvalPolicy(approvalPolicy)
                .subRunPolicy(subRunPolicy)
                .enableAskUserTool(true)
                .enableSubtaskTool(properties.getSubrun().isEnableSubtaskTool())
                .thinkingLevel(config.thinkingLevel())
                .maxTurns(config.maxTurns())
                .steeringMode(properties.getSteeringMode())
                .followUpMode(properties.getFollowUpMode())
                .attachmentLimits(AttachmentLimits.defaults())
                .transportOptions(properties.getHttp().toTransportOptions())
                .pendingQueuePolicy(properties.getPendingQueue().toPendingQueuePolicy())
                .costEstimator(DEMO_COST_ESTIMATOR)
                .costPolicy(CostPolicy.REQUIRE_PRICING)
                .toolSearch(toolSearchOptions)
                .autoRecovery(true)
                .profile(orderAssistantProfile(
                        primaryModel, config.thinkingLevel(), toolExecutionPolicy, config.systemPrompt()))
                .profile(riskReviewerProfile(primaryModel, toolExecutionPolicy, config.systemPrompt()))
                .profile(generalAssistantProfile(
                        primaryModel, config.thinkingLevel(), toolExecutionPolicy, config.systemPrompt()))
                .profile(voiceAssistantProfile(
                        primaryModel, toolExecutionPolicy, config.systemPrompt()))
                .profile(compatAssistantProfile(
                        primaryModel, config.thinkingLevel(), toolExecutionPolicy, config.systemPrompt()))
                .defaultProfile(ORDER_ASSISTANT_PROFILE_ID);

        wireGuardrails(builder, properties.getGuardrail());
        wireToolOutputOffload(builder, toolOutputStore, properties.getToolOutput().getOffload());
        builder.tool(browserCaptureContextTool());

        OperationalMetrics metrics = operationalMetricsProvider == null
                ? null
                : operationalMetricsProvider.getIfAvailable();
        if (metrics != null) {
            builder.operationalMetrics(metrics);
        }
        ExecutionTraceBridge traceBridge = traceBridgeProvider == null
                ? null
                : traceBridgeProvider.getIfAvailable();
        if (traceBridge != null) {
            builder.traceBridge(traceBridge);
        }

        toolScanner.scan(applicationContext);
        Set<AgentTool> seenTools = java.util.Collections.newSetFromMap(new IdentityHashMap<>());
        for (AgentTool tool : agentTools.orderedStream().toList()) {
            if (seenTools.add(tool)) {
                builder.tool(tool);
            }
        }
        for (AgentTool tool : toolScanner.tools()) {
            if (seenTools.add(tool)) {
                builder.tool(tool);
            }
        }
        middlewares.orderedStream().forEach(builder::middleware);
        guardrails.orderedStream().forEach(builder::guardrail);
        guardrailsForRefundValidation(builder);
        promptSections.orderedStream().forEach(builder::promptSection);
        for (AgentExtension extension : extensions.orderedStream().toList()) {
            // Borrow Spring-managed extensions so hot-swaps never close them while keeping snapshot push listeners.
            builder.extension(AgentExtension.borrowed(extension));
        }
        for (DemoOutputContracts.Registration registration : DemoOutputContracts.all()) {
            builder.outputContract(registration.contract());
        }
        return builder.build();
    }

    /** Registers the external client-executed {@code browser_capture_context} tool definition. */
    private static AgentTool browserCaptureContextTool() {
        JsonObject parameters = JsonObject.builder()
                .put("type", "object")
                .put("properties", JsonObject.builder()
                        .put("includeSelection", JsonObject.builder()
                                .put("type", "boolean")
                                .put("description", "Whether to include currently selected text in the captured context.")
                                .build())
                        .put("includeViewport", JsonObject.builder()
                                .put("type", "boolean")
                                .put("description", "Whether to include viewport size and scroll offsets.")
                                .build())
                        .build())
                .put("additionalProperties", false)
                .build();
        return Tools.external(
                new ToolDefinition(
                        "browser_capture_context",
                        "Capture the operator's current browser page context (URL, title, viewport, optional selection) directly from the client via EXTERNAL_CALL suspension.",
                        parameters),
                ToolFlags.builder()
                        .readOnly(true)
                        .concurrencySafe(true)
                        .requiresApproval(false)
                        .prunable(true)
                        .executionTarget(ToolExecutionTarget.EXTERNAL)
                        .build());
    }

    /** Configures built-in prompt-injection, PII-redaction, and length guardrails from properties. */
    private static void wireGuardrails(
            AgentRuntime.Builder builder, JaGuardrailProperties guardrailProperties) {
        if (guardrailProperties == null || !guardrailProperties.isEnabled()) {
            return;
        }
        builder.maxOutputGuardRetries(guardrailProperties.getMaxOutputGuardRetries());
        if (guardrailProperties.isPromptInjectionEnabled()) {
            builder.inputGuardrail(PromptInjectionGuardrail.builder()
                    .mode(guardrailProperties.getPromptInjectionMode())
                    .build());
        }
        if (guardrailProperties.isPiiRedactionEnabled()) {
            PiiRedactionGuardrail pii = PiiRedactionGuardrail.defaults();
            builder.inputGuardrail(pii);
            builder.outputGuardrail(pii);
        }
        if (guardrailProperties.getMaxInputChars() != null) {
            builder.inputGuardrail(ContentLengthGuardrail.builder()
                    .maxChars(guardrailProperties.getMaxInputChars())
                    .action(ContentLengthGuardrail.Action.REJECT)
                    .build());
        }
        if (guardrailProperties.getMaxOutputChars() != null) {
            builder.outputGuardrail(ContentLengthGuardrail.builder()
                    .maxChars(guardrailProperties.getMaxOutputChars())
                    .action(ContentLengthGuardrail.Action.REJECT)
                    .build());
        }
    }

    /** Configures oversized tool-output offloading and automatic {@code read_tool_output} registration. */
    private static void wireToolOutputOffload(
            AgentRuntime.Builder builder,
            ToolOutputStore outputStore,
            JaToolOutputProperties.OffloadProperties offload) {
        builder.toolOutputStore(outputStore);
        if (offload == null || !offload.isEnabled()) {
            return;
        }
        int maxBytes = Math.max(1, offload.getMaxBytes());
        int maxLines = Math.max(1, offload.getMaxLines());
        int previewLines = Math.max(0, offload.getPreviewLines());
        int previewBytes = Math.max(0, offload.getPreviewBytes());
        builder.toolOutputOffloadEnabled(true)
                .toolOutputProjector(new OffloadingToolOutputProjector(
                        outputStore,
                        maxBytes,
                        maxLines,
                        previewLines,
                        previewLines,
                        previewBytes,
                        previewBytes,
                        new DefaultToolOutputProjector(maxBytes, maxLines)));
    }

    /** Registers the authoritative CNY refund-amount validation guardrail before approvals open. */
    private static void guardrailsForRefundValidation(AgentRuntime.Builder builder) {
        builder.guardrail((context, tool, arguments) -> {
            if (!"refund_order".equals(tool.definition().name())) {
                return new GuardrailDecision.Allow();
            }
            try {
                BigDecimal amount = DemoBackendTools.parseExactAmount(arguments.get("amount"));
                DemoRefundLedger.validateAndNormalizeAmount(amount);
                return new GuardrailDecision.Allow();
            } catch (JaException error) {
                return new GuardrailDecision.Deny(error.getMessage());
            }
        });
    }

    /** Builds the effective {@link ToolExecutionPolicy} honoring {@link RuntimeConfig#toolExecutionMode()}. */
    private static ToolExecutionPolicy toolExecutionPolicy(RuntimeConfig config) {
        ToolExecutionPolicy defaults = ToolExecutionPolicy.defaults();
        ToolExecutionMode mode = config.toolExecutionMode();
        int maxConcurrent = mode == ToolExecutionMode.SEQUENTIAL ? 1 : defaults.maxConcurrent();
        return new ToolExecutionPolicy(
                defaults.timeout(), mode, maxConcurrent, defaults.maxReplayAttempts());
    }

    /**
     * Composes the saved user System Prompt with a role instruction so Settings changes take
     * effect across every registered profile while preserving each role's guardrails.
     */
    private static String composeProfileSystemPrompt(String roleInstruction, String savedSystemPrompt) {
        String custom = savedSystemPrompt == null ? "" : savedSystemPrompt.trim();
        return custom.isEmpty() ? roleInstruction : roleInstruction + "\n\n" + custom;
    }

    /** Builds the flagship {@code order-assistant} profile. */
    private static RunProfile orderAssistantProfile(
            ModelRef defaultModel,
            ThinkingLevel thinkingLevel,
            ToolExecutionPolicy toolExecutionPolicy,
            String savedSystemPrompt) {
        return RunProfile.builder(ORDER_ASSISTANT_PROFILE_ID, defaultModel)
                .displayName("订单助手")
                .description("旗舰订单退款分析助手：支持查单、库存核验、交互补全、风险子任务审核与审批退款")
                .systemPrompt(composeProfileSystemPrompt(
                        "你是订单退款分析助手。处理退款前应核验订单与库存，必要时使用 ask_user 补充退款原因，派生 risk-reviewer 子任务审核风险，最后通过 refund_order 发起人工审批退款。",
                        savedSystemPrompt))
                .toolScope(AccessScope.only(ORDER_ASSISTANT_TOOLS))
                .mcpServerScope(AccessScope.none())
                .defaultBudget(RunBudget.builder()
                        .maxModelCalls(24)
                        .maxToolCalls(32)
                        .maxTotalTokens(200_000L)
                        .maxActiveDuration(Duration.ofMinutes(5))
                        .maxCost(new MoneyAmount(new BigDecimal("5.00"), "USD"))
                        .build())
                .toolExecutionPolicy(toolExecutionPolicy)
                .thinkingLevel(thinkingLevel)
                .subRunPolicy(new SubRunPolicy(2, 4, false, RISK_REVIEWER_TOOLS, true))
                .defaultOutputContractId(DemoOutputContracts.ORDER_ANALYSIS_ID)
                .build();
    }

    /** Builds the read-only {@code risk-reviewer} child reviewer profile. */
    private static RunProfile riskReviewerProfile(
            ModelRef defaultModel,
            ToolExecutionPolicy toolExecutionPolicy,
            String savedSystemPrompt) {
        return RunProfile.builder(RISK_REVIEWER_PROFILE_ID, defaultModel)
                .displayName("风险审核员")
                .description("只读子任务审核角色：仅允许查询订单、核验库存与安全计算")
                .systemPrompt(composeProfileSystemPrompt(
                        "你是只读风险审核员。仅使用 query_order、check_inventory 与 calculate 核验风险，严禁发起退款或修改状态。",
                        savedSystemPrompt))
                .toolScope(AccessScope.only(RISK_REVIEWER_TOOLS))
                .mcpServerScope(AccessScope.none())
                .defaultBudget(RunBudget.builder()
                        .maxModelCalls(8)
                        .maxToolCalls(12)
                        .maxTotalTokens(64_000L)
                        .maxActiveDuration(Duration.ofMinutes(2))
                        .maxCost(new MoneyAmount(new BigDecimal("1.00"), "USD"))
                        .build())
                .toolExecutionPolicy(toolExecutionPolicy)
                .thinkingLevel(ThinkingLevel.LOW)
                .subRunPolicy(SubRunPolicy.disabled())
                .build();
    }

    /** Builds the general-purpose {@code general-assistant} profile. */
    private static RunProfile generalAssistantProfile(
            ModelRef defaultModel,
            ThinkingLevel thinkingLevel,
            ToolExecutionPolicy toolExecutionPolicy,
            String savedSystemPrompt) {
        return RunProfile.builder(GENERAL_ASSISTANT_PROFILE_ID, defaultModel)
                .displayName("通用助手")
                .description("通用 Java 21 后端助手：支持计算、知识检索、诊断长任务、技能加载与交互提问")
                .systemPrompt(composeProfileSystemPrompt(
                        "你是 Ja 1.0 通用后端助手，善于排查故障、计算分析、加载技能与协作提问。",
                        savedSystemPrompt))
                .toolScope(AccessScope.only(GENERAL_ASSISTANT_TOOLS))
                .mcpServerScope(AccessScope.none())
                .defaultBudget(RunBudget.builder()
                        .maxModelCalls(24)
                        .maxToolCalls(32)
                        .maxTotalTokens(200_000L)
                        .maxActiveDuration(Duration.ofMinutes(5))
                        .maxCost(new MoneyAmount(new BigDecimal("5.00"), "USD"))
                        .build())
                .toolExecutionPolicy(toolExecutionPolicy)
                .thinkingLevel(thinkingLevel)
                .subRunPolicy(new SubRunPolicy(2, 4, false, Set.of(), true))
                .build();
    }

    /**
     * Builds the dedicated {@code voice-assistant} profile tuned for real-time spoken dialogue:
     * free-text output (no JSON contract), {@link ThinkingLevel#OFF}, and non-blocking voice-safe
     * tools.
     */
    private static RunProfile voiceAssistantProfile(
            ModelRef defaultModel,
            ToolExecutionPolicy toolExecutionPolicy,
            String savedSystemPrompt) {
        return RunProfile.builder(VOICE_ASSISTANT_PROFILE_ID, defaultModel)
                .displayName("语音助手")
                .description("实时语音数字人助手：自然中文口语表达、低首字延迟、仅启用语音安全工具")
                .systemPrompt(composeProfileSystemPrompt(
                        "你是 Ja 实时语音助手。你的所有回复都会被直接朗读给用户听，请始终使用简洁、自然、流畅的中文口语，"
                                + "避免使用 Markdown 标题、代码块、表格、星号和冗长列表；需要查询时间、计算、指标、知识库、订单或库存时优先调用工具。",
                        savedSystemPrompt))
                .toolScope(AccessScope.only(VOICE_ASSISTANT_TOOLS))
                .mcpServerScope(AccessScope.none())
                .defaultBudget(RunBudget.builder()
                        .maxModelCalls(12)
                        .maxToolCalls(16)
                        .maxTotalTokens(128_000L)
                        .maxActiveDuration(Duration.ofMinutes(3))
                        .maxCost(new MoneyAmount(new BigDecimal("2.00"), "USD"))
                        .build())
                .toolExecutionPolicy(toolExecutionPolicy)
                .thinkingLevel(ThinkingLevel.OFF)
                .subRunPolicy(SubRunPolicy.disabled())
                .build();
    }

    /**
     * Builds the dedicated {@code compat-assistant} profile for stateless {@code /api/v1/compat/*}
     * gateway runs: authorizes read-only/non-suspending tools including deferred tools discoverable
     * via {@code tool_search}, while disabling HITL/external-call/sub-run suspensions so compat
     * callers can never leave an orphaned {@code SUSPENDED} run blocking config updates.
     */
    private static RunProfile compatAssistantProfile(
            ModelRef defaultModel,
            ThinkingLevel thinkingLevel,
            ToolExecutionPolicy toolExecutionPolicy,
            String savedSystemPrompt) {
        return RunProfile.builder(COMPAT_ASSISTANT_PROFILE_ID, defaultModel)
                .displayName("协议兼容助手")
                .description("无状态多协议兼容网关助手：仅启用非挂起工具与按需延迟工具检索")
                .systemPrompt(composeProfileSystemPrompt(
                        "你是 Ja 协议兼容网关助手。请直接响应外部客户端请求；仅使用非挂起只读与诊断工具（含按需 tool_search 延迟工具），不要发起需要人工审批或交互挂起的操作。",
                        savedSystemPrompt))
                .toolScope(AccessScope.only(COMPAT_ASSISTANT_TOOLS))
                .mcpServerScope(AccessScope.none())
                .defaultBudget(RunBudget.builder()
                        .maxModelCalls(16)
                        .maxToolCalls(24)
                        .maxTotalTokens(128_000L)
                        .maxActiveDuration(Duration.ofMinutes(3))
                        .maxCost(new MoneyAmount(new BigDecimal("3.00"), "USD"))
                        .build())
                .toolExecutionPolicy(toolExecutionPolicy)
                .thinkingLevel(thinkingLevel)
                .subRunPolicy(SubRunPolicy.disabled())
                .build();
    }

    /** Derives a {@link ContextPolicy} from bound Starter compaction properties overlaid with hot updates. */
    private ContextPolicy contextPolicy(RuntimeConfig config) {
        ContextBudget budget = new ContextBudget(
                config.contextWindowTokens(),
                config.outputReserveTokens(),
                config.autoCompactThreshold(),
                config.keepRecentTurns());
        ContextPolicy base = properties.getCompaction().toContextPolicy(budget);
        return new ContextPolicy(
                budget,
                config.autoCompactEnabled(),
                base.safetyMarginTokens(),
                config.keepRecentTokens(),
                base.targetUtilization(),
                base.protectedToolTokens(),
                base.maxSummaryTokens(),
                base.maxSummaryCalls(),
                config.observationPruningEnabled(),
                config.overflowRecoveryEnabled(),
                base.maxOverflowRecoveryAttempts());
    }

    /** Selects deterministic summary generation in demo mode so compaction stays offline. */
    private static SummaryGenerator summaryGenerator(
            RuntimeConfig config,
            ProviderRegistry registry,
            ModelRef primaryModel,
            ContextPolicy policy) {
        if (config.isDemo() || "deterministic".equalsIgnoreCase(config.summaryMode())) {
            return SummaryGenerator.deterministic();
        }
        ModelProvider provider = registry.resolve(primaryModel);
        return new ModelSummaryGenerator(
                provider, primaryModel, ThinkingLevel.OFF,
                SummaryGenerator.deterministic(), policy.maxSummaryCalls());
    }

    /** Serializes a map payload with Jackson so identifiers and free text are always JSON-escaped. */
    private static String serializeJson(Map<String, Object> payload) {
        try {
            return JSON_MAPPER.writeValueAsString(payload);
        } catch (JsonProcessingException error) {
            throw JaException.internalError("Failed to serialize JSON payload", error);
        }
    }

    /** Converts a generic Jackson-decoded map into a Ja {@link JsonObject}. */
    private static JsonObject toJsonObject(Map<String, Object> values) {
        io.github.kongweiguang.ja.ai.json.JacksonJsonCodec codec =
                new io.github.kongweiguang.ja.ai.json.JacksonJsonCodec();
        try {
            return codec.parseObject(JSON_MAPPER.writeValueAsString(values));
        } catch (Exception error) {
            throw JaException.invalidArgument("Invalid JSON values payload");
        }
    }

    /** Reads the Spring environment safely for direct unit-test construction. */
    private static org.springframework.core.env.Environment safeEnvironment(
            ConfigurableApplicationContext context) {
        return context == null ? null : context.getEnvironment();
    }

    /** Rejects operations after coordinator closure. */
    private void ensureOpen() {
        if (closed) {
            throw JaException.invalidArgument("DemoRuntimeManager is closed");
        }
    }

    /** Atomic snapshot of non-secret config, credentials, provider registry, and capabilities. */
    public record RuntimeSnapshot(
            RuntimeConfig config,
            DemoCredentialResolver.RouteScopedCredentials credentials,
            ProviderRegistry providerRegistry,
            ModelCapabilities modelCapabilities) {
        /** Convenience alias for the active model's truthful capabilities. */
        public ModelCapabilities capabilities() {
            return modelCapabilities;
        }
    }

    /** Accepted or queued run submission outcome. */
    public record RunSubmissionResult(StoredRun run, String state, String operationKey) {
    }

    /** Result of submitting a {@code STEER}, {@code FOLLOW_UP}, {@code CANCEL}, {@code PAUSE}, or {@code RESUME} command. */
    public record RunCommandResult(
            String sessionId,
            String runId,
            String command,
            boolean accepted,
            String state,
            Boolean newlyRequested,
            Boolean terminal) {
    }

    /** Result of cancelling one child run with truthful {@link CancelResult} semantics. */
    public record CancelChildResult(
            String childRunId,
            String state,
            boolean cancelled,
            boolean newlyRequested,
            boolean terminal) {
    }

    /** Enriched {@code OUTCOME_UNKNOWN} intent joined with its real refund ledger voucher. */
    public record UnknownOutcomeDetail(
            ToolIntent intent,
            long revision,
            DemoRefundLedger.RefundRecord ledgerRecord,
            String reconciliationHint) {
    }

    /** Redacted runtime description paired with local validation findings and active store mode. */
    public record RuntimeDiagnostics(
            RuntimeDescription description,
            ValidationReport validation,
            String storeMode) {
    }

    /** MCP server health snapshot paired with its catalog version. */
    public record McpServerSnapshot(McpServerStatus status, long version) {
    }

    /** Planner-calibrated context usage paired with active and compacted message counts. */
    public record ContextUsageSnapshot(
            ContextUsage usage,
            RuntimeConfig config,
            int activeMessageCount,
            int compactedMessageCount) {
    }

    /** Returns a bounded access-ordered LRU map wrapped for thread-safe lookups and updates. */
    private static <K, V> Map<K, V> boundedLruMap(int maxEntries) {
        return Collections.synchronizedMap(new LinkedHashMap<>(64, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<K, V> eldest) {
                return size() > maxEntries;
            }
        });
    }

    /** Computes a deterministic SHA-256 hex digest for command payload fingerprinting. */
    private static String sha256Hex(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
    }

    /** Single-pass aggregate of run states and estimated monetary cost across all stored runs. */
    public record RunStateCounts(
            int activeRuns, int waitingRuns, int unknownOutcomeRuns, BigDecimal totalEstimatedCost) {
    }

    /** Side-effect-free route preview outcome returned by {@link #validateConfig(RuntimeConfigUpdate)}. */
    public record ConfigPreview(
            boolean valid,
            String resolvedEndpoint,
            String normalizedOrigin,
            String authenticationMode,
            String error) {
    }

    /** Combined child title and fallback plain-text summary read from one child tree lookup. */
    public record ChildProjection(String title, String summary) {
    }

    /** Effective structured-output strategy and checkpoint-persisted correction attempt count. */
    public record StructuredOutputMeta(String strategyUsed, int correctionAttempts) {
    }

    /** Resolved contract/profile-defaults/free-text execution policy for one run admission. */
    private record ResolvedOutputPolicy(
            OutputContract<?> contract, boolean useProfileDefaults, String effectiveStrategyName) {
    }

    /** Idempotency key scoping {@code STEER} and {@code FOLLOW_UP} retries cleanly. */
    private record CommandIdempotencyKey(
            SessionKey sessionKey, String runId, String commandType, String operationKey) {
    }

    /** Cached response bound to the exact SHA-256 fingerprint of the original command text. */
    private record CommandIdempotencyEntry(String textFingerprint, RunCommandResult result) {
    }

    /** Mutable generation gate pairing one immutable route snapshot with its live runtime. */
    private static final class Generation {
        private final RuntimeSnapshot snapshot;
        private final AgentRuntime runtime;
        private final AtomicInteger reservations = new AtomicInteger();
        private volatile boolean switching;

        /** Captures the runtime pair before it is published as active. */
        private Generation(RuntimeSnapshot snapshot, AgentRuntime runtime) {
            this.snapshot = Objects.requireNonNull(snapshot, "snapshot");
            this.runtime = Objects.requireNonNull(runtime, "runtime");
        }

        /** Returns the immutable route snapshot used to build this generation. */
        private RuntimeSnapshot snapshot() {
            return snapshot;
        }

        /** Returns the runtime protected by this generation. */
        private AgentRuntime runtime() {
            return runtime;
        }

        /** Adds a caller reservation while lifecycleLock guarantees the switch gate is open. */
        private void reserve() {
            if (switching) {
                throw new IllegalStateException("Cannot reserve a switching runtime generation");
            }
            reservations.incrementAndGet();
        }

        /** Reports whether hot-switch or shutdown has closed this generation to new work. */
        private boolean switching() {
            return switching;
        }

        /** Closes the reservation gate before checking outgoing runs and publishing a replacement. */
        private void beginSwitch() {
            switching = true;
        }

        /** Reopens the reservation gate when a switch attempt fails before publication. */
        private void cancelSwitch() {
            switching = false;
        }

        /** Returns the number of callers still using this generation. */
        private int reservationCount() {
            return reservations.get();
        }

        /** Releases one caller reservation and detects an invalid double release. */
        private void release() {
            if (reservations.decrementAndGet() < 0) {
                throw new IllegalStateException("Runtime generation reservation released twice");
            }
        }
    }

    /** AutoCloseable handle releasing its captured generation exactly once. */
    private static final class GenerationReservation implements AutoCloseable {
        private final Generation generation;
        private final AtomicBoolean closed = new AtomicBoolean();

        /** Retains the generation selected while holding lifecycleLock. */
        private GenerationReservation(Generation generation) {
            this.generation = Objects.requireNonNull(generation, "generation");
        }

        /** Returns the runtime generation held for the reservation's lifetime. */
        private Generation generation() {
            return generation;
        }

        /** Releases the captured generation after execution or admission work completes. */
        @Override
        public void close() {
            if (closed.compareAndSet(false, true)) {
                generation.release();
            }
        }
    }
}
