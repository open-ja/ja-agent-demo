/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static io.github.kongweiguang.ja.demo.application.DemoInput.normalizeOperationKey;
import static io.github.kongweiguang.ja.demo.application.DemoInput.requireId;
import static io.github.kongweiguang.ja.demo.application.DemoInput.requireText;

import io.github.kongweiguang.ja.agent.application.AgentRuntime;
import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalBatchView;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalDecision;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalPolicy;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalStatus;
import io.github.kongweiguang.ja.agent.domain.approval.ApprovalSubmission;
import io.github.kongweiguang.ja.agent.domain.approval.DefaultApprovalArgumentProjector;
import io.github.kongweiguang.ja.agent.domain.context.ContextBudget;
import io.github.kongweiguang.ja.agent.domain.context.ContextPolicy;
import io.github.kongweiguang.ja.agent.domain.context.DefaultCompactionStrategy;
import io.github.kongweiguang.ja.agent.domain.context.DefaultTokenEstimator;
import io.github.kongweiguang.ja.agent.domain.context.ModelSummaryGenerator;
import io.github.kongweiguang.ja.agent.domain.context.PromptSection;
import io.github.kongweiguang.ja.agent.domain.context.SummaryGenerator;
import io.github.kongweiguang.ja.agent.domain.extension.AgentExtension;
import io.github.kongweiguang.ja.agent.domain.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.domain.middleware.GuardrailDecision;
import io.github.kongweiguang.ja.agent.domain.middleware.ToolGuardrail;
import io.github.kongweiguang.ja.agent.domain.output.OutputContract;
import io.github.kongweiguang.ja.agent.domain.output.OutputStrategyMode;
import io.github.kongweiguang.ja.agent.domain.output.StructuredAgentRun;
import io.github.kongweiguang.ja.agent.domain.output.StructuredResult;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.run.RunState;
import io.github.kongweiguang.ja.agent.domain.session.EntryType;
import io.github.kongweiguang.ja.agent.domain.session.MessageCodec;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.domain.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.domain.session.SessionEntry;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.SessionStore;
import io.github.kongweiguang.ja.agent.domain.session.StoredApprovalBatch;
import io.github.kongweiguang.ja.agent.domain.session.StoredAttachment;
import io.github.kongweiguang.ja.agent.domain.session.StoredRun;
import io.github.kongweiguang.ja.agent.domain.subrun.ChildRunHandle;
import io.github.kongweiguang.ja.agent.domain.subrun.ChildRunRequest;
import io.github.kongweiguang.ja.agent.domain.subrun.ChildRunResult;
import io.github.kongweiguang.ja.agent.domain.subrun.SubRunPolicy;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.domain.tool.ToolCallContext;
import io.github.kongweiguang.ja.ai.application.media.AttachmentPolicy;
import io.github.kongweiguang.ja.ai.application.media.AttachmentReader;
import io.github.kongweiguang.ja.ai.domain.json.JsonObject;
import io.github.kongweiguang.ja.ai.domain.json.JsonString;
import io.github.kongweiguang.ja.ai.domain.model.AssistantMessage;
import io.github.kongweiguang.ja.ai.domain.model.AttachmentContent;
import io.github.kongweiguang.ja.ai.domain.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.domain.model.ContentBlock;
import io.github.kongweiguang.ja.ai.domain.model.DocumentContent;
import io.github.kongweiguang.ja.ai.domain.model.Message;
import io.github.kongweiguang.ja.ai.domain.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.TextContent;
import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.ai.domain.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.spi.ProviderRegistry;
import io.github.kongweiguang.ja.ai.domain.spi.RetryPolicy;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.domain.session.SessionTitle;
import io.github.kongweiguang.ja.mcp.application.McpExtension;
import io.github.kongweiguang.ja.mcp.domain.McpServerStatus;
import io.github.kongweiguang.ja.skills.application.SkillCatalog;
import io.github.kongweiguang.ja.skills.domain.SkillDocument;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaAgentProperties;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Comparator;
import java.util.IdentityHashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiPredicate;
import java.util.function.Function;
import java.util.function.Predicate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Thread-safe application coordinator for mutable demo configuration and shared durable sessions.
 *
 * <p>Every runtime generation uses the same {@link SessionStore}, tool beans, extensions, and
 * provider registry. A configuration change is serialized with run acceptance, rejected while any
 * executing or approval-suspended run exists, and swaps in a freshly built immutable
 * {@link AgentRuntime}; existing JDBC history therefore remains available without copying or
 * rewriting it.
 *
 * <p>The coordinator also owns the boundary between the Demo REST application and the Phase 8
 * runtime capabilities: structured output contracts, approval suspension/resume, durable
 * attachment lookup, sub-run delegation, and observability projections.
 *
 * @author kongweiguang
 */
public final class DemoRuntimeManager implements AutoCloseable {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoRuntimeManager.class);
    private static final int SESSION_LIST_PAGE_SIZE = 200;
    private static final int MAX_BACKGROUND_SUMMARY_LENGTH = 2_000;
    private static final int MAX_CHILD_SUMMARY_CODE_POINTS = 2_000;
    private static final String IDLE_RUN_STATE = "IDLE";
    private static final String STRUCTURED_OPERATION_METADATA_PREFIX = "demo.structured-operation.";
    private static final int MAX_RUN_METADATA_ENTRIES = 500;
    private static final Map<String, Set<String>> APPROVAL_ARGUMENT_ALLOWLIST = Map.of(
            "refund_order", Set.of("orderId", "amount", "reason", "currency"),
            "check_inventory", Set.of("orderId", "sku"));
    private static final DefaultApprovalArgumentProjector APPROVAL_ARGUMENT_PROJECTOR =
            DefaultApprovalArgumentProjector.withAllowedFields(APPROVAL_ARGUMENT_ALLOWLIST);

    private final Object lifecycleLock = new Object();
    private final BoundedRunMetadataMap<String, String> streamEpochs =
            new BoundedRunMetadataMap<>(MAX_RUN_METADATA_ENTRIES, this::isTerminalRunId);
    private final BoundedRunMetadataMap<RunIdentity, String> operationKeysByRun =
            new BoundedRunMetadataMap<>(MAX_RUN_METADATA_ENTRIES, this::isTerminalRunIdentity);
    private final BoundedRunMetadataMap<RunIdentity, ApprovalBatchSnapshot> approvalBatchesByRun =
            new BoundedRunMetadataMap<>(MAX_RUN_METADATA_ENTRIES, this::isTerminalRunIdentity);
    private final SessionStore sessionStore;
    private final HttpTransport httpTransport;
    private final RetryPolicy retryPolicy;
    private final ObjectProvider<ModelProvider> modelProviders;
    private final DemoCredentialResolver credentialResolver;
    private final JaAgentProperties properties;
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
    private final AtomicReference<Generation> currentGeneration = new AtomicReference<>();
    private final RunRegistry runRegistry = new RunRegistry();

    private volatile boolean closed;

    /**
     * Builds the initial runtime from the same open extension points used by the Starter.
     *
     * <p>The constructor is called by {@code DemoConfiguration}. This manager is the sole owner of
     * runtime generations; callers must not retain an AgentRuntime reference across config swaps.
     */
    public DemoRuntimeManager(
            SessionStore sessionStore,
            HttpTransport httpTransport,
            RetryPolicy retryPolicy,
            ObjectProvider<ModelProvider> modelProviders,
            DemoCredentialResolver credentialResolver,
            JaAgentProperties properties,
            DemoProperties demoProperties,
            JaToolBeanScanner toolScanner,
            ConfigurableApplicationContext applicationContext,
            ObjectProvider<AgentTool> agentTools,
            ObjectProvider<AgentExtension> extensions,
            ObjectProvider<AgentMiddleware> middlewares,
            ObjectProvider<ToolGuardrail> guardrails,
            ObjectProvider<PromptSection> promptSections,
            SkillCatalog skillCatalog,
            McpExtension mcpExtension) {
        this.sessionStore = Objects.requireNonNull(sessionStore, "sessionStore");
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
        RuntimeConfig initial = RuntimeConfig.from(
                properties, demoProperties, safeEnvironment(applicationContext));
        DemoCredentialResolver.RouteScopedCredentials initialCredentials =
                credentialResolver.prepare(initial, null, false);
        ProviderRegistry initialRegistry = buildProviderRegistry(initialCredentials);
        AgentRuntime initialRuntime = buildRuntime(initial, initialCredentials, initialRegistry);
        credentialResolver.commit(initialCredentials);
        currentGeneration.set(new Generation(
                new RuntimeSnapshot(initial, initialCredentials, initialRegistry), initialRuntime));
    }

    /**
     * Returns one stable epoch for a run in this manager generation.
     *
     * <p>A process restart creates a fresh manager and therefore a fresh epoch, while all response
     * headers, accepted handles, detail snapshots, and event payloads for one run share this value.
     */
    public String streamEpoch(String runId) {
        String id = requireId(runId, "runId");
        return streamEpochs.computeIfAbsent(id, ignored -> "epoch-" + UUID.randomUUID());
    }

    /** Returns the shared durable session store used by every runtime generation. */
    public SessionStore sessionStore() {
        return sessionStore;
    }

    /** Returns the current immutable runtime generation. */
    public AgentRuntime currentRuntime() {
        return currentGeneration.get().runtime();
    }

    /** Returns the current non-secret configuration snapshot. */
    public RuntimeConfig currentConfig() {
        return currentSnapshot().config();
    }

    /** Returns the active runtime model's truthful capabilities for transport projection. */
    public ModelCapabilities currentModelCapabilities() {
        return currentRuntime().model().capabilities();
    }

    /**
     * Returns one atomic immutable snapshot of config, route-scoped credentials, and provider registry.
     *
     * <p>Callers such as connection probing must read this snapshot once and never combine a
     * configuration value with the mutable resolver or a later generation's provider registry.
     */
    public RuntimeSnapshot currentSnapshot() {
        return currentGeneration.get().snapshot();
    }

    /** Returns the current frozen tool catalog snapshot. */
    public List<AgentTool> tools() {
        return currentRuntime().tools().tools();
    }

    /** Returns the reloadable skill catalog used by both runtime and web capabilities. */
    public SkillCatalog skillCatalog() {
        return skillCatalog;
    }

    /** Reads one complete skill, or empty when the validated name is absent. */
    public Optional<SkillDocument> readSkill(String name) {
        return skillCatalog.read(name);
    }

    /**
     * Returns MCP health snapshots while containing optional integration failures.
     *
     * <p>No credential or transport header is included in the returned status objects.
     */
    public List<McpServerStatus> mcpStatuses() {
        try {
            return mcpExtension.statuses();
        } catch (RuntimeException error) {
            LOGGER.warn("MCP health snapshot unavailable: {}", error.getClass().getSimpleName());
            return List.of();
        }
    }

    /** Returns one consistent non-secret credential snapshot for the active route. */
    public DemoCredentialResolver.CredentialStatus credentialStatus() {
        return currentSnapshot().credentials().status();
    }

    /** Returns the number of actively executing runs; approval-suspended runs are excluded. */
    public int activeRunCount() {
        return runRegistry.activeCount();
    }

    /**
     * Returns the number of runs suspended for approval, including durable batches restored after restart.
     *
     * <p>Live suspended handles are counted directly; durable waiting batches without a live handle
     * (for example after a process restart) are counted once from the shared store so health and
     * session summaries remain truthful before the first reconnect.
     */
    public int waitingRunCount() {
        ensureOpen();
        int live = runRegistry.waitingCount();
        int durableOnly = 0;
        for (SessionSnapshot snapshot : listSessions()) {
            Optional<StoredApprovalBatch> open = sessionStore.findOpenBatch(snapshot.key());
            if (open.isEmpty()) {
                continue;
            }
            ApprovalBatchStatus status = open.get().state();
            if (status != ApprovalBatchStatus.WAITING && status != ApprovalBatchStatus.READY) {
                continue;
            }
            String runId = open.get().batch().continuation().runId();
            if (!runRegistry.isSuspended(runId)) {
                durableOnly++;
            }
        }
        return live + durableOnly;
    }

    /** Creates a durable session in the default tenant/user partition. */
    public SessionSnapshot createSession(String title) {
        return createSession(title, DemoOperatorContext.defaultOperator());
    }

    /** Creates a durable session only inside the resolved operator's tenant/user partition. */
    public SessionSnapshot createSession(String title, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        synchronized (lifecycleLock) {
            ensureOpen();
            String normalizedTitle = SessionTitle.createOrDefault(title).value();
            SessionKey key = operator.sessionKey(UUID.randomUUID().toString());
            SessionSnapshot created = sessionStore.createSession(key, normalizedTitle, Map.of());
            currentRuntime().openSession(key);
            return created;
        }
    }

    /**
     * Renames a durable session using the same optimistic-version boundary as message appends.
     *
     * <p>Conflicts are retried against a fresh snapshot so a rename can safely race a background
     * append without overwriting newer metadata.
     */
    public SessionSnapshot renameSession(String sessionId, String title) {
        return renameSession(sessionId, title, DemoOperatorContext.defaultOperator());
    }

    /** Renames one session after verifying the caller's full durable ownership key. */
    public SessionSnapshot renameSession(
            String sessionId, String title, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        String normalizedTitle = SessionTitle.required(title).value();
        AgentSession session = session(id, operator);
        for (int attempt = 0; attempt < 8; attempt++) {
            SessionSnapshot snapshot = session.snapshot();
            try {
                sessionStore.updateMetadata(
                        session.key(), snapshot.version(), normalizedTitle, snapshot.metadata());
                return session.snapshot();
            } catch (SessionConflictException conflict) {
                if (attempt == 7) {
                    throw conflict;
                }
            }
        }
        throw new SessionConflictException(id, "Session metadata kept changing during rename");
    }

    /** Lists durable session headers, newest first, for the default demo partition. */
    public List<SessionSnapshot> listSessions() {
        return listSessions(DemoOperatorContext.defaultOperator());
    }

    /** Lists only sessions belonging to the resolved operator's durable partition. */
    public List<SessionSnapshot> listSessions(DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        ensureOpen();
        List<SessionSnapshot> result = new ArrayList<>();
        int offset = 0;
        while (true) {
            List<SessionSnapshot> page = sessionStore.listSessions(
                    operator.tenantId(), operator.userId(), SESSION_LIST_PAGE_SIZE, offset);
            result.addAll(page);
            if (page.size() < SESSION_LIST_PAGE_SIZE) {
                return List.copyOf(result);
            }
            offset += page.size();
        }
    }

    /** Returns a session facade from the current runtime generation. */
    public AgentSession session(String sessionId) {
        return session(sessionId, DemoOperatorContext.defaultOperator());
    }

    /** Returns a session only when its full key belongs to the resolved operator. */
    public AgentSession session(String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        return session(operator.sessionKey(requireId(sessionId, "sessionId")));
    }

    /** Returns a session after an explicit durable existence and ownership check. */
    public AgentSession session(SessionKey key) {
        ensureOpen();
        Objects.requireNonNull(key, "key");
        if (sessionStore.findSession(key).isEmpty()) {
            throw new DemoNotFoundException("Session not found: " + key.sessionId());
        }
        return currentRuntime().getSession(key);
    }

    /** Switches a session tip after validating that the target belongs to the same durable tree. */
    public SessionSnapshot branch(String sessionId, String targetEntryId) {
        return branch(sessionId, targetEntryId, DemoOperatorContext.defaultOperator());
    }

    /** Switches a session tip only after verifying ownership of the full session key. */
    public SessionSnapshot branch(
            String sessionId, String targetEntryId, DemoOperatorContext operator) {
        String target = requireId(targetEntryId, "targetEntryId");
        AgentSession session = session(sessionId, operator);
        if (session.tree().findEntry(target).isEmpty()) {
            throw new DemoNotFoundException("Session entry not found: " + target);
        }
        return session.branch(target);
    }

    /** Deletes an idle session and its durable tree, rejecting running or waiting work with a conflict. */
    public void deleteSession(String sessionId) {
        deleteSession(sessionId, DemoOperatorContext.defaultOperator());
    }

    /**
     * Deletes an idle session only inside the resolved operator's durable partition.
     *
     * <p>Beyond removing the durable tree, this clears every cached live handle, run-registry
     * entry, stream epoch, operation key, and approval snapshot tied to the session so no stale
     * steering, follow-up, or recovery state can leak into a future session reusing the identity.
     */
    public void deleteSession(String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        synchronized (lifecycleLock) {
            ensureOpen();
            SessionKey key = operator.sessionKey(requireId(sessionId, "sessionId"));
            if (sessionStore.findSession(key).isEmpty()) {
                throw new DemoNotFoundException("Session not found: " + key.sessionId());
            }
            ensureSessionIdle(key);
            // Capture session run ids before removing them from the live registry so every
            // per-run cache (epochs, operation keys, approval snapshots) can be purged exactly.
            Set<String> sessionRunIds = new LinkedHashSet<>();
            for (SessionEntry entry : sessionStore.loadEntries(key)) {
                if (entry.payload() instanceof JsonObject object
                        && object.get("runId") instanceof JsonString runId) {
                    sessionRunIds.add(runId.value());
                }
            }
            currentRuntime().deleteSession(key);
            runRegistry.removeSession(key.sessionId());
            for (String runId : sessionRunIds) {
                streamEpochs.removeIf((id, ignored) -> id.equals(runId));
            }
            operationKeysByRun.removeIf((identity, ignored) -> identity.sessionKey().equals(key));
            approvalBatchesByRun.removeIf((identity, ignored) -> identity.sessionKey().equals(key));
        }
    }

    /** Starts one serial plain run and gives a default-titled session a useful truncated title. */
    public AgentRun startRun(String sessionId, String text, String operationKey) {
        return startRun(sessionId, text, List.of(), operationKey, null, null);
    }

    /**
     * Starts one serial run from optional text and validated attachments, optionally structured.
     *
     * <p>Attachment formats, limits, and model capability negotiation are validated before any
     * durable mutation. The first-prompt title update intentionally happens before
     * {@code session.prompt}/{@code promptStructured} so it can never lose a version race against a
     * fast approval suspension. Structured contracts are resolved from the built-in registry and
     * registered on every runtime generation.
     *
     * @param sessionId target durable session identity
     * @param text optional prompt text (non-blank required when no attachments are present)
     * @param attachments optional validated attachment content blocks
     * @param operationKey optional idempotency key covering the whole request
     * @param outputContractId optional built-in structured-output contract id
     * @param outputStrategy optional strategy override (AUTO, NATIVE_JSON_SCHEMA, TOOL_FALLBACK)
     * @return the accepted run handle (a typed {@link StructuredAgentRun} when structured)
     */
    public AgentRun startRun(
            String sessionId,
            String text,
            List<AttachmentContent> attachments,
            String operationKey,
            String outputContractId,
            String outputStrategy) {
        return startRun(
                sessionId, text, attachments, operationKey, outputContractId, outputStrategy,
                DemoOperatorContext.defaultOperator());
    }

    /** Starts one run after enforcing the resolved operator's full session ownership boundary. */
    public AgentRun startRun(
            String sessionId,
            String text,
            List<AttachmentContent> attachments,
            String operationKey,
            String outputContractId,
            String outputStrategy,
            DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        String key = normalizeOperationKey(operationKey);
        List<AttachmentContent> incoming = attachments == null ? List.of() : attachments;
        boolean hasText = text != null && !text.isBlank();
        if (!hasText && incoming.isEmpty()) {
            throw new IllegalArgumentException("text or attachments is required");
        }
        String prompt = hasText ? requireText(text, "text", 20_000) : null;
        String contractId = normalizeOptionalText(outputContractId, "outputContractId", 128);
        String strategyName = normalizeOptionalText(outputStrategy, "outputStrategy", 32);
        if (contractId == null && strategyName != null) {
            throw new IllegalArgumentException("outputStrategy requires outputContractId");
        }
        OutputContract<?> contract = null;
        if (contractId != null) {
            DemoOutputContracts.Registration registration = DemoOutputContracts.find(contractId)
                    .orElseThrow(() -> new IllegalArgumentException(
                            "Unsupported outputContractId: " + contractId));
            contract = registration.contract();
            if (strategyName != null) {
                contract = contract.withStrategy(parseOutputStrategy(strategyName));
            }
        }
        String structuredOperationKey = key;
        if (contract != null && structuredOperationKey == null) {
            structuredOperationKey = "demo-structured-" + UUID.randomUUID();
        }
        List<AttachmentContent> attachmentCopy = new ArrayList<>(incoming.size());
        synchronized (lifecycleLock) {
            ensureOpen();
            AgentRuntime runtime = currentRuntime();
            AttachmentPolicy policy = runtime.attachmentPolicy();
            List<ContentBlock> blocks = new ArrayList<>(incoming.size() + 1);
            if (prompt != null) {
                blocks.add(TextContent.of(prompt));
            }
            for (AttachmentContent attachment : incoming) {
                Objects.requireNonNull(attachment, "attachment");
                policy.validate(attachment);
                blocks.add(attachment);
                attachmentCopy.add(attachment);
            }
            UserMessage message = new UserMessage(List.copyOf(blocks));
            if (!attachmentCopy.isEmpty()) {
                policy.validate(List.of(message), runtime.model().capabilities());
            }
            String titleSource = prompt != null ? prompt : attachmentTitle(attachmentCopy);
            AgentSession session = session(id, operator);
            if (contract != null) {
                registerStructuredOperation(session, structuredOperationKey, contract.id());
            }
            SessionTitleUpdater.updateIfDefault(session, sessionStore, titleSource);
            AgentRun run;
            if (contract != null) {
                run = session.promptStructured(message, contract, structuredOperationKey);
            } else {
                run = session.prompt(message, key);
            }
            if (key != null) {
                operationKeysByRun.put(new RunIdentity(session.key(), run.runId()), key);
            }
            runRegistry.register(run);
            return run;
        }
    }

    /** Returns the active executing run id for a session, or null when no run executes. */
    public String activeRunId(String sessionId) {
        return activeRunId(sessionId, DemoOperatorContext.defaultOperator());
    }

    /** Returns an active run id only after verifying session ownership. */
    public String activeRunId(String sessionId, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        session(id, operator);
        return runRegistry.activeRunId(id);
    }

    /**
     * Returns the waiting-approval run id for a session, or null when none waits.
     *
     * <p>Besides the live registry this consults the durable open approval batch so a process
     * restart can still surface the suspended run before its in-memory handle is rebuilt.
     */
    public String suspendedRunId(String sessionId) {
        return suspendedRunId(sessionId, DemoOperatorContext.defaultOperator());
    }

    /** Returns a live or durable suspended run id within the caller's ownership partition. */
    public String suspendedRunId(String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        SessionKey key = operator.sessionKey(id);
        session(key);
        return suspendedRunId(key, id, runRegistry.activeRunId(id));
    }

    /** Resolves a live or durable suspended run using an already captured active run identity. */
    private String suspendedRunId(SessionKey key, String sessionId, String activeRunId) {
        String live = runRegistry.suspendedRunId(sessionId);
        if (live != null) {
            return live;
        }
        if (activeRunId != null) {
            return null;
        }
        return sessionStore.findOpenBatch(key)
                .filter(batch -> batch.state() == ApprovalBatchStatus.WAITING
                        || batch.state() == ApprovalBatchStatus.READY)
                .map(batch -> batch.batch().continuation().runId())
                .orElse(null);
    }

    /** Returns the current session run state label: RUNNING/WAITING_APPROVAL/IDLE (or explicit state). */
    public String runState(String sessionId) {
        return runState(sessionId, DemoOperatorContext.defaultOperator());
    }

    /** Returns run state after verifying the caller's session ownership. */
    public String runState(String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        SessionKey key = operator.sessionKey(id);
        session(key);
        String activeId = runRegistry.activeRunId(id);
        return runState(activeId, suspendedRunId(key, id, activeId));
    }

    /**
     * Captures one atomic run and operation-key snapshot for detail and summary projections.
     *
     * <p>Start, decision, and resume transitions share {@code lifecycleLock}, so all derived
     * fields (active run, suspended run, state, recovery run, and operation key) are resolved from
     * the same captured run identity and can never mix two runs during a transition.
     */
    public SessionRunSnapshot sessionRunSnapshot(
            String sessionId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        SessionKey key = operator.sessionKey(id);
        synchronized (lifecycleLock) {
            session(key);
            String activeId = runRegistry.activeRunId(id);
            String suspendedId = suspendedRunId(key, id, activeId);
            String recoveryRunId = activeId != null ? activeId : suspendedId;
            String operationKey = recoveryRunId == null
                    ? null
                    : operationKeyForRun(key, recoveryRunId);
            String eligibleParentRunId = resolveEligibleParentRunId(key, activeId, suspendedId);
            boolean hasRuns = !sessionStore.listRuns(key).isEmpty();
            return new SessionRunSnapshot(
                    activeId,
                    suspendedId,
                    runState(activeId, suspendedId),
                    recoveryRunId,
                    operationKey,
                    eligibleParentRunId,
                    hasRuns);
        }
    }

    /**
     * Resolves the explicit eligible parent run for manual child delegation.
     *
     * <p>Priority order: live active/suspended run in the registry (when its state is eligible),
     * then the chronologically newest durable {@link StoredRun} from {@link
     * SessionStore#listRuns(SessionKey)} whose effective state is eligible. The durable list is
     * already ordered {@code createdAt ASC, runId ASC}, so iterating from the end yields the
     * newest first. A live handle's state takes precedence over the stored state so an in-flight
     * {@code CANCEL_REQUESTED} is excluded immediately. Returns null when no eligible run exists.
     */
    private String resolveEligibleParentRunId(
            SessionKey key, String activeId, String suspendedId) {
        // First check live active / suspended runs in the registry.
        if (activeId != null) {
            Optional<AgentRun> live = runRegistry.find(activeId);
            if (live.isPresent() && isEligibleParentState(live.get().state())) {
                return activeId;
            }
        }
        if (suspendedId != null) {
            Optional<AgentRun> live = runRegistry.find(suspendedId);
            if (live.isPresent() && isEligibleParentState(live.get().state())) {
                return suspendedId;
            }
        }
        // Fall back to the durable store, iterating newest-first from the chronologically ordered list.
        List<StoredRun> durableRuns = sessionStore.listRuns(key);
        for (int index = durableRuns.size() - 1; index >= 0; index--) {
            StoredRun stored = durableRuns.get(index);
            RunState effectiveState = stored.state();
            Optional<AgentRun> liveHandle = runRegistry.find(stored.runId());
            if (liveHandle.isPresent()) {
                effectiveState = liveHandle.get().state();
            }
            if (isEligibleParentState(effectiveState)) {
                return stored.runId();
            }
        }
        return null;
    }

    /**
     * Returns whether a run state is eligible as a parent for manual child delegation.
     *
     * <p>{@code CANCEL_REQUESTED} and {@code CANCELLED} are excluded because the sub-run executor
     * rejects spawning from those states; every other non-null state (including terminal COMPLETED
     * and FAILED) is eligible.
     */
    private static boolean isEligibleParentState(RunState state) {
        return state != null
                && state != RunState.CANCEL_REQUESTED
                && state != RunState.CANCELLED;
    }

    /** Derives one run-state label from the captured active and suspended run identities. */
    private String runState(String activeId, String suspendedId) {
        if (activeId != null) {
            Optional<AgentRun> active = runRegistry.find(activeId);
            if (active.isPresent()) {
                return active.get().state().name();
            }
        }
        if (suspendedId != null) {
            return RunState.WAITING_APPROVAL.name();
        }
        return IDLE_RUN_STATE;
    }

    /** Returns the safe domain view of the session's pending approval batch, if any. */
    public Optional<ApprovalBatchView> pendingApprovals(String sessionId) {
        return pendingApprovals(sessionId, DemoOperatorContext.defaultOperator());
    }

    /** Returns the pending approval view only within the caller's ownership partition. */
    public Optional<ApprovalBatchView> pendingApprovals(
            String sessionId, DemoOperatorContext operator) {
        return session(sessionId, operator).pendingApprovals();
    }

    /** Returns the authoritative durable open batch and lifecycle state for web projection. */
    public Optional<ApprovalBatchSnapshot> approvalBatch(SessionKey key) {
        session(key);
        Optional<StoredApprovalBatch> stored = sessionStore.findOpenBatch(key);
        if (stored.isEmpty()) {
            return Optional.empty();
        }
        ApprovalBatchSnapshot snapshot = new ApprovalBatchSnapshot(
                toBatchView(stored.get()), stored.get().state());
        approvalBatchesByRun.put(
                new RunIdentity(key, stored.get().batch().continuation().runId()), snapshot);
        return Optional.of(snapshot);
    }

    /** Returns the latest known batch for SSE enrichment without exposing another tenant's run. */
    public Optional<ApprovalBatchSnapshot> approvalBatchForRun(SessionKey key, String runId) {
        session(key);
        RunIdentity identity = new RunIdentity(key, requireId(runId, "runId"));
        Optional<StoredApprovalBatch> open = sessionStore.findOpenBatch(key)
                .filter(batch -> runId.equals(batch.batch().continuation().runId()));
        if (open.isPresent()) {
            ApprovalBatchSnapshot snapshot = new ApprovalBatchSnapshot(
                    toBatchView(open.get()), open.get().state());
            approvalBatchesByRun.put(identity, snapshot);
            return Optional.of(snapshot);
        }
        return Optional.ofNullable(approvalBatchesByRun.get(identity));
    }

    /**
     * Records one human approval decision and returns the refreshed batch continuation metadata.
     *
     * <p>The batch is captured before the submission and reloaded after it so the response carries
     * the post-decision batch version, remaining pending count, and whether execution actually
     * resumed even when the final claim happened synchronously inside the same call.
     */
    public ApprovalSubmissionOutcome submitApprovalDecision(
            String sessionId,
            String approvalId,
            long expectedSessionVersion,
            ApprovalDecision decision,
            String reason,
            String decidedBy) {
        return submitApprovalDecision(
                sessionId, approvalId, expectedSessionVersion, decision, reason, decidedBy,
                DemoOperatorContext.defaultOperator());
    }

    /** Records one attributed human decision within the caller's durable ownership boundary. */
    public ApprovalSubmissionOutcome submitApprovalDecision(
            String sessionId,
            String approvalId,
            long expectedSessionVersion,
            ApprovalDecision decision,
            String reason,
            String decidedBy,
            DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        String normalizedApprovalId = requireId(approvalId, "approvalId");
        Objects.requireNonNull(decision, "decision");
        ApprovalSubmission submission = new ApprovalSubmission(
                normalizedApprovalId, expectedSessionVersion, decision, reason);
        synchronized (lifecycleLock) {
            ensureOpen();
            AgentSession session = session(id, operator);
            Optional<StoredApprovalBatch> before = sessionStore.findOpenBatch(session.key());
            String batchId = before.map(batch -> batch.batch().batchId()).orElse(null);
            AgentRun returned = session.resume(submission, decidedBy);
            runRegistry.register(returned);
            String runId = returned.runId();
            StoredApprovalBatch storedAfter = null;
            if (batchId != null) {
                storedAfter = sessionStore.findBatch(session.key(), batchId).orElse(null);
            }
            ApprovalBatchStatus afterStatus = storedAfter == null ? null : storedAfter.state();
            boolean open = afterStatus == ApprovalBatchStatus.WAITING
                    || afterStatus == ApprovalBatchStatus.READY
                    || afterStatus == ApprovalBatchStatus.EXECUTING
                    || afterStatus == ApprovalBatchStatus.OUTCOME_UNKNOWN;
            ApprovalBatchView view = open ? toBatchView(storedAfter) : null;
            if (view == null && storedAfter == null) {
                view = session.pendingApprovals().orElse(null);
                if (view != null) {
                    batchId = view.batchId();
                }
            }
            if (view != null && afterStatus != null) {
                approvalBatchesByRun.put(
                        new RunIdentity(session.key(), runId),
                        new ApprovalBatchSnapshot(view, afterStatus));
            }
            int remaining = view == null
                    ? 0
                    : (int) view.approvals().stream()
                            .filter(item -> item.status() == ApprovalStatus.PENDING)
                            .count();
            boolean resumed = afterStatus == ApprovalBatchStatus.EXECUTING
                    || returned.state() != RunState.WAITING_APPROVAL;
            RunState state = returned.state();
            if (afterStatus == ApprovalBatchStatus.EXECUTING
                    && state == RunState.WAITING_APPROVAL) {
                state = RunState.RUNNING;
            }
            return new ApprovalSubmissionOutcome(
                    runId,
                    batchId,
                    state,
                    view == null ? 0L : view.batchVersion(),
                    remaining,
                    resumed,
                    view,
                    afterStatus);
        }
    }

    /** Resumes a ready or persisted approval batch and registers the returned handle for SSE. */
    public AgentRun resumeRun(String sessionId, String runId) {
        return resumeRun(sessionId, runId, DemoOperatorContext.defaultOperator());
    }

    /** Resumes one owned ready batch without permitting cross-partition run recovery. */
    public AgentRun resumeRun(String sessionId, String runId, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        String normalizedRunId = requireId(runId, "runId");
        synchronized (lifecycleLock) {
            ensureOpen();
            AgentRun run = session(id, operator).resume(normalizedRunId);
            runRegistry.register(run);
            return run;
        }
    }

    /** Finds an executing, suspended, or recently terminal run, restoring durable runs after restart. */
    public AgentRun requireRun(String runId) {
        return requireRun(runId, DemoOperatorContext.defaultOperator());
    }

    /** Finds or restores a run only when its durable record belongs to the resolved operator. */
    public AgentRun requireRun(String runId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(runId, "runId");
        ensureOpen();
        Optional<AgentRun> registered = runRegistry.find(id);
        if (registered.isPresent()) {
            SessionKey ownedKey = operator.sessionKey(registered.get().sessionId());
            if (sessionStore.findRun(ownedKey, id).isEmpty()) {
                throw new DemoNotFoundException("Run not found: " + id);
            }
            return registered.get();
        }
        StoredRun stored = findStoredRun(id, operator)
                .orElseThrow(() -> new DemoNotFoundException("Run not found: " + id));
        AgentSession session = currentRuntime().getSession(stored.sessionKey());
        if (!stored.state().isTerminal()) {
            if (stored.outputContractId() != null) {
                Optional<OutputContract<?>> contract = resolveStoredContract(stored);
                if (contract.isPresent()) {
                    AgentRun restored = session.restoreStructured(id, contract.get());
                    runRegistry.register(restored);
                    return restored;
                }
            }
            if (stored.state() == RunState.WAITING_APPROVAL) {
                AgentRun restored = session.resume(id);
                runRegistry.register(restored);
                return restored;
            }
        }
        AgentRun restored = session.findRun(id)
                .orElseThrow(() -> new DemoNotFoundException("Run not found: " + id));
        runRegistry.register(restored);
        return restored;
    }

    /**
     * Returns the structured-output projection for one owned run, live or restored from storage.
     *
     * <p>The durable record and verified contract fingerprint drive reconstruction. Failed terminal
     * runs retain their invalid projection, correction count, strategy fallback, and raw final JSON
     * instead of disappearing from refresh and restart recovery.
     */
    public Optional<StructuredOutputSnapshot> structuredOutput(String runId) {
        return structuredOutput(runId, DemoOperatorContext.defaultOperator());
    }

    /** Returns one structured result only when the run belongs to the resolved operator. */
    public Optional<StructuredOutputSnapshot> structuredOutput(
            String runId, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(runId, "runId");
        ensureOpen();
        Optional<StoredRun> stored = Optional.empty();
        Optional<AgentRun> registered = runRegistry.find(id);
        if (registered.isPresent()) {
            stored = sessionStore.findRun(operator.sessionKey(registered.get().sessionId()), id);
        }
        if (stored.isEmpty()) {
            stored = findStoredRun(id, operator);
        }
        return stored.flatMap(this::structuredOutput);
    }

    /** Rebuilds one structured snapshot from its exact durable run and tenant-scoped session. */
    private Optional<StructuredOutputSnapshot> structuredOutput(StoredRun stored) {
        String id = stored.runId();
        if (stored.outputContractId() == null || stored.outputContractFingerprint() == null) {
            return Optional.empty();
        }
        Optional<OutputContract<?>> contractOpt = resolveStoredContract(stored);
        if (contractOpt.isEmpty()) {
            return Optional.empty();
        }
        OutputContract<?> contract = contractOpt.get();
        String contractName = contractName(contract.id());
        if (!stored.state().isTerminal()) {
            return Optional.of(new StructuredOutputSnapshot(
                    id, stored.finalEntryId(), contract.id(), contractName,
                    contract.strategy(), 0, false, null, contract.schema(), null));
        }
        AgentSession session = currentRuntime().getSession(stored.sessionKey());
        try {
            StructuredAgentRun<?> restored = session.restoreStructured(id, contract);
            StructuredResult<?> result =
                    restored.structuredResult().toCompletableFuture().getNow(null);
            if (result == null) {
                return Optional.of(new StructuredOutputSnapshot(
                        id, stored.finalEntryId(), contract.id(), contractName,
                        contract.strategy(), 0, false, null, contract.schema(), null));
            }
            Object value = result.value();
            boolean valid = value != null && stored.state() == RunState.COMPLETED;
            OutputStrategyMode strategy = result.strategyUsed() != null
                    ? result.strategyUsed()
                    : contract.strategy();
            return Optional.of(new StructuredOutputSnapshot(
                    id,
                    stored.finalEntryId(),
                    contract.id(),
                    contractName,
                    strategy,
                    result.correctionAttempts(),
                    valid,
                    valid ? value : null,
                    contract.schema(),
                    rawFinalAssistantJson(session, stored)));
        } catch (RuntimeException error) {
            return Optional.of(new StructuredOutputSnapshot(
                    id,
                    stored.finalEntryId(),
                    contract.id(),
                    contractName,
                    contract.strategy(),
                    0,
                    false,
                    null,
                    contract.schema(),
                    rawFinalAssistantJson(session, stored)));
        }
    }

    /** Returns all durable structured projections keyed by their exact final assistant entry id. */
    public Map<String, StructuredOutputSnapshot> structuredOutputs(String sessionId) {
        return structuredOutputs(sessionId, DemoOperatorContext.defaultOperator());
    }

    /**
     * Reconstructs every indexed structured run in one owned session, including historical branches.
     *
     * <p>Operation keys are indexed in session metadata before prompt acceptance, so no in-memory
     * run registry or "last assistant" heuristic is required after a restart.
     */
    public Map<String, StructuredOutputSnapshot> structuredOutputs(
            String sessionId, DemoOperatorContext operator) {
        SessionKey key = operator.sessionKey(requireId(sessionId, "sessionId"));
        AgentSession session = session(key);
        SessionSnapshot snapshot = session.snapshot();
        Set<String> candidateRunIds = new LinkedHashSet<>();
        for (String metadataKey : snapshot.metadata().keySet()) {
            if (!metadataKey.startsWith(STRUCTURED_OPERATION_METADATA_PREFIX)) {
                continue;
            }
            String operationKey = decodeStructuredOperationKey(metadataKey);
            if (operationKey != null) {
                sessionStore.findRunIdByOperationKey(key, operationKey).ifPresent(candidateRunIds::add);
            }
        }
        for (SessionEntry entry : sessionStore.loadEntries(key)) {
            if (entry.payload() instanceof JsonObject object
                    && object.get("runId") instanceof JsonString runId) {
                candidateRunIds.add(runId.value());
            }
        }
        Map<String, StructuredOutputSnapshot> projections = new LinkedHashMap<>();
        for (String runId : candidateRunIds) {
            Optional<StoredRun> stored = sessionStore.findRun(key, runId);
            if (stored.isEmpty() || stored.get().finalEntryId() == null) {
                continue;
            }
            structuredOutput(stored.get()).ifPresent(output ->
                    projections.putIfAbsent(stored.get().finalEntryId(), output));
        }
        return Map.copyOf(projections);
    }

    /** Looks up one stored attachment strictly under the default Demo session partition. */
    public Optional<StoredAttachment> findAttachment(String sessionId, String attachmentId) {
        return findAttachment(sessionId, attachmentId, DemoOperatorContext.defaultOperator());
    }

    /** Looks up an attachment only after verifying the caller's full session ownership key. */
    public Optional<StoredAttachment> findAttachment(
            String sessionId, String attachmentId, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        String attachment = requireId(attachmentId, "attachmentId");
        SessionKey key = operator.sessionKey(id);
        session(key);
        return sessionStore.findAttachment(key, attachment);
    }

    /** Resolves an operation key through the durable store without restoring or resuming its run. */
    public Optional<StoredRun> findOperation(SessionKey key, String operationKey) {
        session(key);
        String normalized = normalizeOperationKey(operationKey);
        if (normalized == null) {
            throw new IllegalArgumentException("operationKey must not be blank");
        }
        return sessionStore.findRunIdByOperationKey(key, normalized)
                .flatMap(runId -> sessionStore.findRun(key, runId));
    }

    /** Returns the requested operation key for the active or suspended run, when one is present. */
    public String activeOperationKey(String sessionId, DemoOperatorContext operator) {
        return sessionRunSnapshot(sessionId, operator).activeOperationKey();
    }

    /** Resolves a run's public operation key from live, approval, or checkpoint metadata. */
    private String operationKeyForRun(SessionKey key, String runId) {
        RunIdentity identity = new RunIdentity(key, runId);
        String mapped = operationKeysByRun.get(identity);
        if (mapped != null) {
            return mapped;
        }
        Optional<StoredApprovalBatch> open = sessionStore.findOpenBatch(key)
                .filter(batch -> runId.equals(batch.batch().continuation().runId()));
        if (open.isPresent()) {
            String operationKey = open.get().batch().continuation().operationKey();
            if (operationKey != null && !operationKey.isBlank()) {
                operationKeysByRun.put(identity, operationKey);
                return operationKey;
            }
        }
        List<SessionEntry> entries = sessionStore.loadEntries(key);
        for (int index = entries.size() - 1; index >= 0; index--) {
            if (!(entries.get(index).payload() instanceof JsonObject object)
                    || !(object.get("runId") instanceof JsonString objectRunId)
                    || !runId.equals(objectRunId.value())) {
                continue;
            }
            String operationKey = stringValue(object.get("operationKey"));
            if (operationKey == null
                    && object.get("continuation") instanceof JsonObject continuation) {
                operationKey = stringValue(continuation.get("operationKey"));
            }
            if (operationKey != null && !operationKey.isBlank()) {
                operationKeysByRun.put(identity, operationKey);
                return operationKey;
            }
        }
        return null;
    }

    /** Reads a nullable string from the domain JSON object model. */
    private static String stringValue(io.github.kongweiguang.ja.ai.domain.json.JsonValue value) {
        return value instanceof JsonString string ? string.value() : null;
    }

    /**
     * Spawns one delegated child run in its own durable session and registers its live stream.
     *
     * <p>Registering the child handle makes {@code GET /runs/{childRunId}/events} work during live
     * delegation without waiting for the parent to finish.
     */
    public ChildRunViewData spawnChild(
            String sessionId,
            String parentRunId,
            String task,
            String backgroundSummary,
            boolean inheritContext) {
        return spawnChild(
                sessionId, parentRunId, task, backgroundSummary, inheritContext,
                DemoOperatorContext.defaultOperator());
    }

    /** Spawns a child only under an owned parent session and run. */
    public ChildRunViewData spawnChild(
            String sessionId,
            String parentRunId,
            String task,
            String backgroundSummary,
            boolean inheritContext,
            DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(sessionId, "sessionId");
        String parentId = requireId(parentRunId, "parentRunId");
        String taskText = requireText(task, "task", 20_000);
        String background = backgroundSummary == null ? null : backgroundSummary.trim();
        if (background != null && background.length() > MAX_BACKGROUND_SUMMARY_LENGTH) {
            throw new IllegalArgumentException("backgroundSummary is too long");
        }
        ChildRunRequest request = new ChildRunRequest(
                UserMessage.text(taskText), background, inheritContext);
        synchronized (lifecycleLock) {
            ensureOpen();
            AgentSession session = session(id, operator);
            ChildRunHandle handle = session.spawnChild(parentId, request);
            runRegistry.register(handle.run());
            SessionKey parentKey = session.key();
            StoredRun stored = sessionStore.findRun(handle.sessionKey(), handle.run().runId())
                    .orElseThrow(() -> new IllegalStateException(
                            "Child run was not persisted: " + handle.run().runId()));
            return toChildViewData(parentKey, parentId, stored);
        }
    }

    /** Lists all child runs spawned by one parent run, ordered by creation time. */
    public List<ChildRunViewData> listChildren(String sessionId, String parentRunId) {
        return listChildren(sessionId, parentRunId, DemoOperatorContext.defaultOperator());
    }

    /** Lists children only within the caller's durable parent-session partition. */
    public List<ChildRunViewData> listChildren(
            String sessionId, String parentRunId, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        String parentId = requireId(parentRunId, "parentRunId");
        SessionKey parentKey = operator.sessionKey(id);
        session(parentKey);
        return sessionStore.findChildRuns(parentKey, parentId).stream()
                .map(stored -> toChildViewData(parentKey, parentId, stored))
                .toList();
    }

    /** Lists every child run spawned from any run in this session for session detail recovery. */
    public List<ChildRunViewData> listSessionChildren(String sessionId) {
        return listSessionChildren(sessionId, DemoOperatorContext.defaultOperator());
    }

    /** Lists all child projections for one owned session during detail recovery. */
    public List<ChildRunViewData> listSessionChildren(
            String sessionId, DemoOperatorContext operator) {
        String id = requireId(sessionId, "sessionId");
        SessionKey parentKey = operator.sessionKey(id);
        session(parentKey);
        LinkedHashSet<String> parentRunIds = new LinkedHashSet<>();
        for (SessionSnapshot snapshot : listSessions(operator)) {
            Map<String, String> metadata = snapshot.metadata();
            if (id.equals(metadata.get("parentSessionId"))) {
                String parentRunId = metadata.get("parentRunId");
                if (parentRunId != null && !parentRunId.isBlank()) {
                    parentRunIds.add(parentRunId);
                }
            }
        }
        Map<String, StoredRun> unique = new LinkedHashMap<>();
        for (String parentRunId : parentRunIds) {
            for (StoredRun stored : sessionStore.findChildRuns(parentKey, parentRunId)) {
                unique.putIfAbsent(stored.sessionKey().sessionId() + "|" + stored.runId(), stored);
            }
        }
        return unique.values().stream()
                .sorted(Comparator.comparing(StoredRun::createdAt).thenComparing(StoredRun::runId))
                .map(stored -> toChildViewData(parentKey, stored.parentRunId(), stored))
                .toList();
    }

    /** Returns an attachment reader enforcing the active runtime's configured attachment limits. */
    public AttachmentReader attachmentReader() {
        ensureOpen();
        return new AttachmentReader(currentRuntime().attachmentLimits());
    }

    /** Queues inner-loop steering only while the addressed run is still actively executing. */
    public void steer(String runId, String text) {
        steer(runId, text, DemoOperatorContext.defaultOperator());
    }

    /** Queues steering only for an active run owned by the resolved operator. */
    public void steer(String runId, String text, DemoOperatorContext operator) {
        String message = requireText(text, "text", 20_000);
        String id = requireId(runId, "runId");
        AgentRun run = requireRun(id, operator);
        runRegistry.requireActive(id);
        session(run.sessionId(), operator).steer(message);
    }

    /** Queues outer-loop follow-up only while the addressed run is still actively executing. */
    public void followUp(String runId, String text) {
        followUp(runId, text, DemoOperatorContext.defaultOperator());
    }

    /** Queues follow-up only for an active run owned by the resolved operator. */
    public void followUp(String runId, String text, DemoOperatorContext operator) {
        String message = requireText(text, "text", 20_000);
        String id = requireId(runId, "runId");
        AgentRun run = requireRun(id, operator);
        runRegistry.requireActive(id);
        session(run.sessionId(), operator).followUp(message);
    }

    /**
     * Requests cooperative cancellation for an executing or waiting-approval run.
     *
     * <p>Active runs and durable waiting approvals are both routed through the owning
     * {@code AgentSession}, which also cascades cancellation to active child runs and durably closes
     * every frozen tool call with an explicit unexecuted cancellation result.
     */
    public void abort(String runId, String reason) {
        abort(runId, reason, DemoOperatorContext.defaultOperator());
    }

    /** Aborts one owned run while preserving durable recovery for unrelated operators. */
    public void abort(String runId, String reason, DemoOperatorContext operator) {
        Objects.requireNonNull(operator, "operator");
        String id = requireId(runId, "runId");
        String normalizedReason = normalizeAbortReason(reason);
        ensureOpen();
        Optional<AgentRun> registered = runRegistry.find(id);
        if (registered.isPresent()) {
            AgentRun run = requireRun(id, operator);
            if (run.state().isTerminal()) {
                return;
            }
            session(run.sessionId(), operator).abort(normalizedReason);
            return;
        }
        StoredRun stored = findStoredRun(id, operator)
                .orElseThrow(() -> new DemoNotFoundException("Run not found: " + id));
        if (stored.state().isTerminal()) {
            return;
        }
        currentRuntime().getSession(stored.sessionKey()).abort(normalizedReason);
    }

    /**
     * Validates and atomically swaps runtime configuration while preserving the shared session store.
     *
     * <p>The new runtime is built before the old one is closed. Any executing run, approval-suspended
     * run, or durable open approval batch rejected because its recovery point is bound to the old
     * model route and tool definitions. Credential material is applied only after a successful build.
     */
    public RuntimeConfig updateConfig(RuntimeConfigUpdate update) {
        Objects.requireNonNull(update, "update");
        synchronized (lifecycleLock) {
            ensureOpen();
            ensureNoOpenRunsForConfigSwitch();
            RuntimeConfig candidate = RuntimeRouteFactory.mergedConfig(currentConfig(), update);
            // Validate the complete internal endpoint while preserving the public base URL.
            RuntimeRouteFactory.modelRef(candidate, demoProperties);
            boolean clear = Boolean.TRUE.equals(update.clearApiKey());
            DemoCredentialResolver.RouteScopedCredentials candidateCredentials =
                    credentialResolver.prepare(candidate, update.apiKey(), clear);
            ProviderRegistry candidateRegistry = buildProviderRegistry(candidateCredentials);
            AgentRuntime replacement = buildRuntime(candidate, candidateCredentials, candidateRegistry);
            Generation previous = currentGeneration.get();
            credentialResolver.commit(candidateCredentials);
            currentGeneration.set(new Generation(
                    new RuntimeSnapshot(candidate, candidateCredentials, candidateRegistry), replacement));
            if (previous != null) {
                previous.runtime().close();
            }
            LOGGER.info("Demo runtime switched to mode={}, provider={}, api={}, model={}",
                    candidate.mode(), candidate.provider(), candidate.api(), candidate.model());
            return candidate;
        }
    }

    /** Closes the current generation and all actively executing work, preserving durable suspended runs. */
    @Override
    public void close() {
        synchronized (lifecycleLock) {
            if (closed) {
                return;
            }
            closed = true;
            runRegistry.abortAll("Demo application shutdown");
            Generation current = currentGeneration.get();
            if (current != null) {
                current.runtime().close();
            }
            runRegistry.clear();
            streamEpochs.clear();
            operationKeysByRun.clear();
            approvalBatchesByRun.clear();
            credentialResolver.configure("", null, true);
        }
    }

    /** Creates one provider registry bound only to the supplied immutable credential snapshot. */
    private ProviderRegistry buildProviderRegistry(
            DemoCredentialResolver.RouteScopedCredentials credentials) {
        ProviderRegistry registry = ProviderRegistry.createDefault(
                httpTransport, credentials, retryPolicy);
        modelProviders.orderedStream().forEach(registry::register);
        return registry;
    }

    /** Builds one immutable generation using the Starter's open tool and extension ports. */
    private AgentRuntime buildRuntime(
            RuntimeConfig config,
            DemoCredentialResolver.RouteScopedCredentials credentials,
            ProviderRegistry providerRegistry) {
        toolScanner.scan(applicationContext);
        JaAgentProperties.ApprovalProperties approval = properties.getApproval();
        ModelRef modelRef = RuntimeRouteFactory.modelRef(config, demoProperties);
        ContextPolicy contextPolicy = buildContextPolicy(config);
        SummaryGenerator summaryGenerator =
                buildSummaryGenerator(config, modelRef, providerRegistry, contextPolicy.maxSummaryCalls());
        AgentRuntime.Builder builder = AgentRuntime.builder()
                .model(modelRef)
                .providerRegistry(providerRegistry)
                .credentialResolver(credentials)
                .sessionStore(sessionStore)
                .systemPrompt(config.systemPrompt())
                .maxTurns(config.maxTurns())
                .toolExecutionMode(config.toolExecutionMode())
                .steeringMode(properties.getSteeringMode())
                .followUpMode(properties.getFollowUpMode())
                .thinkingLevel(config.thinkingLevel())
                .compaction(
                        contextPolicy,
                        new DefaultCompactionStrategy(new DefaultTokenEstimator(), summaryGenerator))
                .approvalPolicy(new ApprovalPolicy(
                        approval.getTimeout(),
                        APPROVAL_ARGUMENT_PROJECTOR,
                        approval.getPolicyRevision()))
                .attachmentLimits(AttachmentLimits.defaults())
                .subRunPolicy(SubRunPolicy.defaults())
                .enableSubtaskTool(true);
        Integer maxTokens = properties.getModel().getMaxTokens();
        if (maxTokens != null && maxTokens > 0) {
            builder.maxTokens(maxTokens);
        }
        for (DemoOutputContracts.Registration registration : DemoOutputContracts.all()) {
            builder.outputContract(registration.contract());
        }
        Map<String, AgentTool> discovered = new LinkedHashMap<>();
        agentTools.orderedStream().forEach(tool -> registerDiscovered(discovered, tool));
        toolScanner.tools().forEach(tool -> registerDiscovered(discovered, tool));
        discovered.values().forEach(builder::tool);
        extensions.orderedStream().forEach(builder::extension);
        Set<AgentMiddleware> seenMiddlewares =
                Collections.newSetFromMap(new IdentityHashMap<>());
        middlewares.orderedStream()
                .filter(seenMiddlewares::add)
                .forEach(builder::middleware);
        guardrails.orderedStream().forEach(builder::guardrail);
        builder.guardrail(new RefundAmountGuardrail());
        promptSections.orderedStream().forEach(builder::promptSection);
        return builder.build();
    }

    /**
     * Pre-approval guardrail rejecting invalid CNY refund amounts before an approval batch exists.
     *
     * <p>The guardrail runs during tool-call preflight, before the framework freezes an approval
     * request. This guarantees the amount a human sees in the approval UI is exactly the amount
     * that will execute: values like {@code 12.345} or {@code 12.340} (raw scale > 2) are rejected
     * with a clear error and zero ledger writes, while {@code 128}, {@code 128.5}, and {@code
     * 128.50} are normalized to the same exact 2-decimal value. Validation is delegated to the
     * single authoritative {@link DemoRefundLedger#validateAndNormalizeAmount(BigDecimal)} so no
     * rule is duplicated.
     *
     * @author kongweiguang
     */
    private static final class RefundAmountGuardrail implements ToolGuardrail {
        private static final String REFUND_TOOL = "refund_order";

        /** Validates the refund amount argument and denies invalid values before approval. */
        @Override
        public GuardrailDecision evaluate(
                ToolCallContext context, AgentTool tool, JsonObject arguments) {
            if (tool == null || !REFUND_TOOL.equals(tool.definition().name()) || arguments == null) {
                return new GuardrailDecision.Allow();
            }
            io.github.kongweiguang.ja.ai.domain.json.JsonValue amountValue = arguments.get("amount");
            if (amountValue == null) {
                // No amount argument supplied; the tool's own boundary validation will reject it.
                return new GuardrailDecision.Allow();
            }
            java.math.BigDecimal amount;
            try {
                amount = io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools
                        .parseExactAmount(amountValue);
            } catch (RuntimeException error) {
                return new GuardrailDecision.Deny(error.getMessage(), false);
            }
            if (amount == null) {
                return new GuardrailDecision.Deny(
                        "refund_order amount must be a numeric CNY value", false);
            }
            try {
                io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger
                        .validateAndNormalizeAmount(amount);
            } catch (RuntimeException error) {
                return new GuardrailDecision.Deny(error.getMessage(), false);
            }
            return new GuardrailDecision.Allow();
        }
    }

    /**
     * Builds the live {@link ContextPolicy} by overlaying {@link RuntimeConfig} overrides onto
     * environment defaults and clamping token reserves for smaller custom windows.
     */
    private ContextPolicy buildContextPolicy(RuntimeConfig config) {
        org.springframework.core.env.Environment env = safeEnvironment(applicationContext);
        ContextBudget budget = new ContextBudget(
                config.contextWindowTokens(),
                config.outputReserveTokens(),
                config.autoCompactThreshold(),
                config.keepRecentTurns());
        int usable = budget.usableInputTokens();
        int safetyMargin = Math.min(
                envInt(env, "ja.agent.compaction.safety-margin-tokens", 2_048),
                usable / 10);
        int keepRecentTokens = Math.max(0, Math.min(config.keepRecentTokens(), Math.max(1, usable)));
        double rawTarget = envDouble(env, "ja.agent.compaction.target-utilization", 0.55);
        double targetUtilization = Math.min(
                rawTarget > 0.0 && rawTarget <= 1.0 ? rawTarget : 0.55,
                config.autoCompactThreshold());
        int protectedToolTokens = Math.min(
                envInt(env, "ja.agent.compaction.pruning.protect-recent-tokens", 8_192),
                usable / 4);
        int rawMaxSummaryTokens = envInt(env, "ja.agent.compaction.summary.max-tokens", 3_072);
        int maxSummaryTokens = Math.max(
                1,
                Math.min(rawMaxSummaryTokens, Math.max(256, budget.outputReserveTokens())));
        int maxSummaryCalls = Math.max(1, envInt(env, "ja.agent.compaction.summary.max-calls", 4));
        int maxOverflowAttempts = Math.max(
                0, envInt(env, "ja.agent.compaction.overflow-recovery.max-attempts", 1));
        return new ContextPolicy(
                budget,
                config.autoCompactEnabled(),
                Math.max(0, safetyMargin),
                keepRecentTokens,
                targetUtilization,
                Math.max(0, protectedToolTokens),
                maxSummaryTokens,
                maxSummaryCalls,
                config.observationPruningEnabled(),
                config.overflowRecoveryEnabled(),
                maxOverflowAttempts);
    }

    /**
     * Resolves the summary generator from {@code summaryMode}: {@code deterministic} stays offline,
     * {@code model} targets the active provider with deterministic fallback, and {@code auto} uses
     * the active model only for live routes.
     */
    private static SummaryGenerator buildSummaryGenerator(
            RuntimeConfig config,
            ModelRef modelRef,
            ProviderRegistry providerRegistry,
            int maxSummaryCalls) {
        String mode = config.summaryMode();
        boolean useModel = "model".equals(mode) || ("auto".equals(mode) && !config.isDemo());
        if (!useModel) {
            return SummaryGenerator.deterministic();
        }
        try {
            ModelProvider provider = providerRegistry.resolve(modelRef);
            return new ModelSummaryGenerator(
                    provider,
                    modelRef,
                    ThinkingLevel.OFF,
                    SummaryGenerator.deterministic(),
                    maxSummaryCalls);
        } catch (RuntimeException error) {
            LOGGER.warn("Falling back to deterministic summary generator for provider={}: {}",
                    modelRef.provider(), error.getMessage());
            return SummaryGenerator.deterministic();
        }
    }

    /** Safely reads the Spring environment; mocked test contexts may omit it. */
    private static org.springframework.core.env.Environment safeEnvironment(
            ConfigurableApplicationContext context) {
        return context == null ? null : context.getEnvironment();
    }

    /** Reads an optional integer property from the environment with a safe fallback. */
    private static int envInt(
            org.springframework.core.env.Environment env, String key, int fallback) {
        return env == null ? fallback : env.getProperty(key, Integer.class, fallback);
    }

    /** Reads an optional double property from the environment with a safe fallback. */
    private static double envDouble(
            org.springframework.core.env.Environment env, String key, double fallback) {
        return env == null ? fallback : env.getProperty(key, Double.class, fallback);
    }

    /** Registers one discovered tool while rejecting accidental duplicate contracts. */
    private static void registerDiscovered(Map<String, AgentTool> discovered, AgentTool tool) {
        String name = tool.definition().name();
        AgentTool previous = discovered.putIfAbsent(name, tool);
        if (previous != null && previous != tool) {
            throw new IllegalArgumentException("Duplicate tool name: " + name);
        }
    }

    /** Rejects deletion or branching through the session's own active and waiting-run boundaries. */
    private void ensureSessionIdle(SessionKey key) {
        if (runRegistry.activeRunId(key.sessionId()) != null
                || runRegistry.suspendedRunId(key.sessionId()) != null) {
            throw new SessionBusyException(key.sessionId());
        }
        currentRuntime().getSession(key).activeRun().ifPresent(run -> {
            throw new SessionBusyException(key.sessionId());
        });
        if (sessionStore.findOpenBatch(key).isPresent()) {
            throw new SessionBusyException(key.sessionId());
        }
    }

    /** Rejects config swaps while any executing run or durable open approval batch exists. */
    private void ensureNoOpenRunsForConfigSwitch() {
        runRegistry.ensureNoActiveOrSuspendedRuns();
        for (SessionSnapshot snapshot : listSessions()) {
            if (sessionStore.findOpenBatch(snapshot.key()).isPresent()) {
                throw new SessionBusyException(snapshot.sessionId());
            }
        }
    }

    /** Finds a durable run only inside the resolved operator's tenant/user partition. */
    private Optional<StoredRun> findStoredRun(String runId, DemoOperatorContext operator) {
        ensureOpen();
        int offset = 0;
        while (true) {
            List<SessionSnapshot> page = sessionStore.listSessions(
                    operator.tenantId(), operator.userId(), SESSION_LIST_PAGE_SIZE, offset);
            for (SessionSnapshot snapshot : page) {
                Optional<StoredRun> run = sessionStore.findRun(snapshot.key(), runId);
                if (run.isPresent()) {
                    return run;
                }
            }
            if (page.size() < SESSION_LIST_PAGE_SIZE) {
                return Optional.empty();
            }
            offset += page.size();
        }
    }

    /** Resolves the built-in or runtime contract matching a stored run's persisted fingerprint. */
    private Optional<OutputContract<?>> resolveStoredContract(StoredRun stored) {
        if (stored.outputContractId() == null || stored.outputContractFingerprint() == null) {
            return Optional.empty();
        }
        Optional<OutputContract<?>> builtIn = DemoOutputContracts.find(stored.outputContractId())
                .map(DemoOutputContracts.Registration::contract)
                .filter(contract -> contract.fingerprint().equals(stored.outputContractFingerprint()));
        if (builtIn.isPresent()) {
            return builtIn;
        }
        return currentRuntime().findOutputContract(stored.outputContractId())
                .filter(contract -> contract.fingerprint().equals(stored.outputContractFingerprint()));
    }

    /** Returns the human-readable contract name used by the structured-output response projection. */
    private static String contractName(String contractId) {
        return DemoOutputContracts.find(contractId)
                .map(DemoOutputContracts.Registration::name)
                .orElse(contractId);
    }

    /**
     * Indexes a structured operation before prompt acceptance while metadata CAS is still legal.
     *
     * <p>The encoded metadata key is durable and tenant-scoped with the session. Decode failures are
     * ignored during projection so unrelated or older metadata can never break session rendering.
     */
    private void registerStructuredOperation(
            AgentSession session, String operationKey, String contractId) {
        String metadataKey = STRUCTURED_OPERATION_METADATA_PREFIX + Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(operationKey.getBytes(StandardCharsets.UTF_8));
        for (int attempt = 0; attempt < 8; attempt++) {
            SessionSnapshot snapshot = session.snapshot();
            if (snapshot.metadata().containsKey(metadataKey)) {
                return;
            }
            if (sessionStore.findOpenBatch(session.key()).isPresent()) {
                throw new IllegalStateException("Cannot index a structured run inside an open approval batch");
            }
            Map<String, String> metadata = new LinkedHashMap<>(snapshot.metadata());
            metadata.putIfAbsent(metadataKey, contractId);
            try {
                sessionStore.updateMetadata(
                        session.key(), snapshot.version(), snapshot.title(), metadata);
                return;
            } catch (SessionConflictException conflict) {
                if (attempt == 7) {
                    throw conflict;
                }
            }
        }
    }

    /** Decodes one durable structured-operation metadata key, returning null when malformed. */
    private static String decodeStructuredOperationKey(String metadataKey) {
        String encoded = metadataKey.substring(STRUCTURED_OPERATION_METADATA_PREFIX.length());
        try {
            return new String(Base64.getUrlDecoder().decode(encoded), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    /** Reconstructs the canonical final assistant JSON for a durable structured run. */
    private String rawFinalAssistantJson(AgentSession session, StoredRun stored) {
        try {
            List<SessionEntry> entries = sessionStore.loadEntries(session.key());
            SessionEntry target = null;
            SessionEntry lastAssistant = null;
            boolean started = stored.firstEntryId() == null;
            for (SessionEntry entry : entries) {
                if (!started) {
                    if (entry.id().equals(stored.firstEntryId())) {
                        started = true;
                    } else {
                        continue;
                    }
                }
                if (entry.type() == EntryType.MESSAGE && isAssistantPayload(entry)) {
                    lastAssistant = entry;
                    if (entry.id().equals(stored.finalEntryId())) {
                        target = entry;
                        break;
                    }
                }
            }
            if (target == null && stored.finalEntryId() != null) {
                for (SessionEntry entry : entries) {
                    if (entry.id().equals(stored.finalEntryId()) && isAssistantPayload(entry)) {
                        target = entry;
                        break;
                    }
                }
            }
            if (target == null && stored.finalEntryId() == null) {
                target = lastAssistant;
            }
            if (target == null) {
                return null;
            }
            Message decoded = MessageCodec.fromJson(target.payload());
            if (decoded instanceof AssistantMessage assistant) {
                return assistant.text();
            }
            return null;
        } catch (RuntimeException error) {
            return null;
        }
    }

    /** Returns whether a message entry payload carries an assistant variant without decoding bodies. */
    private static boolean isAssistantPayload(SessionEntry entry) {
        return entry.payload() instanceof JsonObject object
                && object.get("type") instanceof JsonString type
                && "assistant".equals(type.value());
    }

    /** Builds the client-facing child run projection from durable and live state. */
    private ChildRunViewData toChildViewData(
            SessionKey parentKey, String parentRunId, StoredRun stored) {
        SessionKey childKey = stored.sessionKey();
        Optional<AgentRun> live = currentRuntime().findSession(childKey)
                .flatMap(session -> session.findRun(stored.runId()));
        live.ifPresent(runRegistry::register);
        RunState state = live.map(AgentRun::state).orElse(stored.state());
        ChildRunResult result = currentRuntime().subRunExecutor()
                .findChildResult(parentKey, parentRunId, childKey.sessionId(), stored.runId())
                .orElse(null);
        int turns = result != null ? result.turns() : stored.turns();
        long durationMillis = result != null
                ? result.duration().toMillis()
                : stored.activeDuration().toMillis();
        String errorMessage = result != null ? result.errorMessage() : stored.errorMessage();
        String summary = result != null && result.finalMessage() != null
                ? clipChildSummary(result.finalMessage().text())
                : null;
        String title = sessionStore.findSession(childKey)
                .map(SessionSnapshot::title)
                .orElse(null);
        return new ChildRunViewData(
                childKey.sessionId(),
                stored.runId(),
                parentKey.sessionId(),
                parentRunId,
                title,
                state.name(),
                turns,
                summary,
                errorMessage,
                durationMillis,
                stored.createdAt());
    }

    /** Builds one safe domain approval batch view from durable state for response projections. */
    private ApprovalBatchView toBatchView(StoredApprovalBatch stored) {
        return new ApprovalBatchView(
                stored.batch().batchId(),
                stored.batch().continuation().runId(),
                stored.batchVersion(),
                stored.batch().expectedSessionVersion(),
                stored.approvals(),
                currentRuntime().clock().instant());
    }

    /** Bounds a child summary by Unicode code points so surrogate pairs are never split. */
    private static String clipChildSummary(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }
        String trimmed = value.strip();
        if (trimmed.codePointCount(0, trimmed.length()) <= MAX_CHILD_SUMMARY_CODE_POINTS) {
            return trimmed;
        }
        return trimmed.substring(
                0,
                trimmed.offsetByCodePoints(0, MAX_CHILD_SUMMARY_CODE_POINTS)) + "…";
    }

    /** Derives a useful initial title when a request carries attachments but no prompt text. */
    private static String attachmentTitle(List<AttachmentContent> attachments) {
        for (AttachmentContent attachment : attachments) {
            if (attachment instanceof DocumentContent document
                    && document.fileName() != null
                    && !document.fileName().isBlank()) {
                return document.fileName();
            }
        }
        return "Attachment conversation";
    }

    /** Validates and normalizes an optional output contract or strategy selector. */
    private static String normalizeOptionalText(String value, String field, int maximumLength) {
        if (value == null || value.isBlank()) {
            return null;
        }
        String trimmed = value.trim();
        if (trimmed.length() > maximumLength) {
            throw new IllegalArgumentException(field + " is too long");
        }
        return trimmed;
    }

    /** Parses a case-insensitive output strategy name or hyphenated alias. */
    private static OutputStrategyMode parseOutputStrategy(String value) {
        String normalized = value.trim().toUpperCase(Locale.ROOT).replace('-', '_');
        try {
            return OutputStrategyMode.valueOf(normalized);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Unsupported outputStrategy: " + value);
        }
    }

    /** Normalizes an abort reason with the same bounds as the existing REST contract. */
    private static String normalizeAbortReason(String reason) {
        String normalized = reason == null || reason.isBlank()
                ? "Cancelled by demo client"
                : reason.trim();
        if (normalized.length() > 500) {
            throw new IllegalArgumentException("reason is too long");
        }
        return normalized;
    }

    /** Rejects use after application shutdown. */
    private void ensureOpen() {
        if (closed) {
            throw new IllegalStateException("Demo runtime manager is closed");
        }
    }

    /**
     * Immutable approval decision response metadata including refreshed batch continuation state.
     *
     * @param runId owning run identity
     * @param batchId approval batch identity
     * @param state observed or logically resumed run state
     * @param batchVersion latest batch version after the decision and optional claim
     * @param remaining count of approvals still pending in the batch
     * @param resumed whether the decision completed the batch and resumed execution
     * @param batch refreshed safe approval batch view, may be null when the batch closed
     * @param batchStatus authoritative durable batch lifecycle state, nullable for legacy fallback
     */
    public record ApprovalSubmissionOutcome(
            String runId,
            String batchId,
            RunState state,
            long batchVersion,
            int remaining,
            boolean resumed,
            ApprovalBatchView batch,
            ApprovalBatchStatus batchStatus) {
        /** Backward-compatible outcome construction for application-layer tests. */
        public ApprovalSubmissionOutcome(
                String runId,
                String batchId,
                RunState state,
                long batchVersion,
                int remaining,
                boolean resumed,
                ApprovalBatchView batch) {
            this(runId, batchId, state, batchVersion, remaining, resumed, batch, null);
        }
    }

    /** Durable open-batch view paired with its authoritative lifecycle state. */
    public record ApprovalBatchSnapshot(
            ApprovalBatchView view,
            ApprovalBatchStatus state) {
        /** Rejects incomplete snapshots at the application boundary. */
        public ApprovalBatchSnapshot {
            Objects.requireNonNull(view, "view");
            Objects.requireNonNull(state, "state");
        }
    }

    /**
     * Structured-output projection for one run, live or durably restored.
     *
     * @param runId owning run identity
     * @param finalEntryId exact persisted final assistant entry id, nullable when none was stored
     * @param contractId stable contract identity
     * @param contractName human-readable contract name
     * @param strategyUsed strategy which produced the accepted output
     * @param correctionAttempts number of structured-output correction attempts
     * @param valid whether a completed run produced a validated value
     * @param value typed validated result record, or null when invalid
     * @param schema contract JSON Schema object
     * @param rawJson canonical final assistant JSON text, or null when unavailable
     */
    public record StructuredOutputSnapshot(
            String runId,
            String finalEntryId,
            String contractId,
            String contractName,
            OutputStrategyMode strategyUsed,
            int correctionAttempts,
            boolean valid,
            Object value,
            Object schema,
            String rawJson) {
    }

    /**
     * Child-run projection shared by spawn and list endpoints.
     *
     * @param childSessionId dedicated child session identity
     * @param childRunId child run identity
     * @param parentSessionId owning parent session identity
     * @param parentRunId owning parent run identity
     * @param title child session title
     * @param state latest child run state label
     * @param turns completed turns
     * @param summary bounded final assistant summary when completed
     * @param errorMessage safe terminal failure message, if any
     * @param durationMillis active child execution duration
     * @param createdAt child run creation timestamp
     */
    public record ChildRunViewData(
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

    /**
     * Immutable atomic runtime snapshot published together with each generation.
     *
     * <p>The provider registry is constructed around the exact route-scoped credentials instance
     * captured here and must never be mutated after publication.
     */
    public record RuntimeSnapshot(
            RuntimeConfig config,
            DemoCredentialResolver.RouteScopedCredentials credentials,
            ProviderRegistry providerRegistry) {
        /** Rejects incomplete snapshots at the publication boundary. */
        public RuntimeSnapshot {
            Objects.requireNonNull(config, "config");
            Objects.requireNonNull(credentials, "credentials");
            Objects.requireNonNull(providerRegistry, "providerRegistry");
        }
    }

    /** Returns whether a run has no live handle or is already terminal and safe to evict. */
    private boolean isTerminalRunId(String runId) {
        return runRegistry.find(runId)
                .map(run -> run.state().isTerminal())
                .orElse(true);
    }

    /** Returns whether an identity-scoped run is terminal in live memory or durable storage. */
    private boolean isTerminalRunIdentity(RunIdentity identity) {
        Optional<AgentRun> live = runRegistry.find(identity.runId());
        if (live.isPresent()
                && live.get().sessionId().equals(identity.sessionKey().sessionId())) {
            return live.get().state().isTerminal();
        }
        return sessionStore.findRun(identity.sessionKey(), identity.runId())
                .map(stored -> stored.state().isTerminal())
                .orElse(true);
    }

    /**
     * Captures one consistent run recovery projection for session detail and summary adapters.
     *
     * @param activeRunId currently executing run, nullable
     * @param suspendedRunId run waiting for approval, nullable
     * @param runState derived public run state label
     * @param recoveryRunId single captured active-or-suspended run identity for epoch and key
     * @param activeOperationKey operation key belonging to the exact recalled recovery run
     * @param eligibleParentRunId explicit parent run eligible for manual child delegation, nullable
     *     only when the session has zero runs at all
     * @param hasRuns true iff the session has at least one live or durable run in
     *     {@code sessionStore.listRuns(key)} — even if all runs are cancelled and even if zero
     *     messages were appended
     */
    public record SessionRunSnapshot(
            String activeRunId,
            String suspendedRunId,
            String runState,
            String recoveryRunId,
            String activeOperationKey,
            String eligibleParentRunId,
            boolean hasRuns) {
        /** Backward-compatible snapshot without the explicit eligible parent run. */
        public SessionRunSnapshot(
                String activeRunId,
                String suspendedRunId,
                String runState,
                String recoveryRunId,
                String activeOperationKey) {
            this(activeRunId, suspendedRunId, runState, recoveryRunId, activeOperationKey, null, false);
        }

        /** Backward-compatible snapshot with eligible parent but without hasRuns. */
        public SessionRunSnapshot(
                String activeRunId,
                String suspendedRunId,
                String runState,
                String recoveryRunId,
                String activeOperationKey,
                String eligibleParentRunId) {
            this(activeRunId, suspendedRunId, runState, recoveryRunId, activeOperationKey,
                    eligibleParentRunId, false);
        }
    }

    /**
     * Bounded access-ordered cache for per-run epochs and recovery metadata.
     *
     * <p>When capacity is exceeded it evicts the least-recently-used terminal entries first so
     * active or suspended runs keep their epoch and operation identity. If every entry is still
     * non-terminal it deterministically evicts the oldest entry to guarantee the memory bound.
     */
    private static final class BoundedRunMetadataMap<K, V> {
        private final LinkedHashMap<K, V> entries = new LinkedHashMap<>(16, 0.75f, true);
        private final int maxEntries;
        private final Predicate<K> terminal;

        private BoundedRunMetadataMap(int maxEntries, Predicate<K> terminal) {
            if (maxEntries <= 0) {
                throw new IllegalArgumentException("maxEntries must be positive");
            }
            this.maxEntries = maxEntries;
            this.terminal = Objects.requireNonNull(terminal, "terminal");
        }

        /** Reads one cached value while marking it most recently used. */
        private synchronized V get(K key) {
            return entries.get(key);
        }

        /** Computes and caches a missing value, evicting terminal entries if over capacity. */
        private synchronized V computeIfAbsent(
                K key, Function<? super K, ? extends V> mapping) {
            V existing = entries.get(key);
            if (existing != null) {
                return existing;
            }
            V value = mapping.apply(key);
            entries.put(key, value);
            evictIfNeeded();
            return value;
        }

        /** Stores or refreshes one cached value, evicting terminal entries if over capacity. */
        private synchronized void put(K key, V value) {
            entries.put(key, value);
            evictIfNeeded();
        }

        /** Removes entries matching a key/value predicate, used for explicit session deletion. */
        private synchronized void removeIf(BiPredicate<? super K, ? super V> predicate) {
            entries.entrySet().removeIf(entry -> predicate.test(entry.getKey(), entry.getValue()));
        }

        /** Clears all entries during manager shutdown. */
        private synchronized void clear() {
            entries.clear();
        }

        /** Evicts oldest terminal entries first, then oldest overall to retain a hard bound. */
        private void evictIfNeeded() {
            while (entries.size() > maxEntries) {
                Iterator<Map.Entry<K, V>> iterator = entries.entrySet().iterator();
                boolean removed = false;
                while (iterator.hasNext()) {
                    Map.Entry<K, V> entry = iterator.next();
                    if (terminal.test(entry.getKey())) {
                        iterator.remove();
                        removed = true;
                        break;
                    }
                }
                if (!removed) {
                    Iterator<Map.Entry<K, V>> oldest = entries.entrySet().iterator();
                    if (oldest.hasNext()) {
                        oldest.next();
                        oldest.remove();
                    }
                }
            }
        }
    }

    /** Full tenant-scoped identity used by operation and approval recovery caches. */
    private record RunIdentity(SessionKey sessionKey, String runId) {
    }

    /** Pairs a published snapshot with its generation's runtime handle. */
    private record Generation(RuntimeSnapshot snapshot, AgentRuntime runtime) {
        /** Rejects incomplete generations. */
        private Generation {
            Objects.requireNonNull(snapshot, "snapshot");
            Objects.requireNonNull(runtime, "runtime");
        }
    }
}
