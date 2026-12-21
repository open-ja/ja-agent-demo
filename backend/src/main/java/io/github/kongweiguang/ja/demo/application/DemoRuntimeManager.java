/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static io.github.kongweiguang.ja.demo.application.DemoInput.normalizeOperationKey;
import static io.github.kongweiguang.ja.demo.application.DemoInput.requireId;
import static io.github.kongweiguang.ja.demo.application.DemoInput.requireText;

import io.github.kongweiguang.ja.ai.domain.model.UserMessage;
import io.github.kongweiguang.ja.ai.domain.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.spi.ProviderRegistry;
import io.github.kongweiguang.ja.ai.domain.spi.RetryPolicy;
import io.github.kongweiguang.ja.agent.application.AgentRuntime;
import io.github.kongweiguang.ja.agent.application.AgentSession;
import io.github.kongweiguang.ja.agent.domain.context.DefaultCompactionStrategy;
import io.github.kongweiguang.ja.agent.domain.context.PromptSection;
import io.github.kongweiguang.ja.agent.domain.extension.AgentExtension;
import io.github.kongweiguang.ja.agent.domain.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.domain.middleware.ToolGuardrail;
import io.github.kongweiguang.ja.agent.domain.run.AgentRun;
import io.github.kongweiguang.ja.agent.domain.session.SessionBusyException;
import io.github.kongweiguang.ja.agent.domain.session.SessionConflictException;
import io.github.kongweiguang.ja.agent.domain.session.SessionKey;
import io.github.kongweiguang.ja.agent.domain.session.SessionSnapshot;
import io.github.kongweiguang.ja.agent.domain.session.SessionStore;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.demo.domain.session.SessionTitle;
import io.github.kongweiguang.ja.mcp.application.McpExtension;
import io.github.kongweiguang.ja.mcp.domain.McpServerStatus;
import io.github.kongweiguang.ja.skills.application.SkillCatalog;
import io.github.kongweiguang.ja.skills.domain.SkillDocument;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaAgentProperties;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Thread-safe application coordinator for mutable demo configuration and shared durable sessions.
 *
 * <p>Every runtime generation uses the same {@link SessionStore}, tool beans, extensions, and
 * provider registry. A configuration change is serialized with run acceptance, rejected while any
 * run is active, and swaps in a freshly built immutable {@link AgentRuntime}; existing JDBC history
 * therefore remains available without copying or rewriting it.
 *
 * @author kongweiguang
 */
public final class DemoRuntimeManager implements AutoCloseable {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoRuntimeManager.class);
    private static final int SESSION_LIST_PAGE_SIZE = 200;

    private final Object lifecycleLock = new Object();
    private final SessionStore sessionStore;
    private final HttpTransport httpTransport;
    private final RetryPolicy retryPolicy;
    private final ObjectProvider<ModelProvider> modelProviders;
    private final DemoCredentialResolver credentialResolver;
    private final JaAgentProperties properties;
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
        this.toolScanner = Objects.requireNonNull(toolScanner, "toolScanner");
        this.applicationContext = Objects.requireNonNull(applicationContext, "applicationContext");
        this.agentTools = Objects.requireNonNull(agentTools, "agentTools");
        this.extensions = Objects.requireNonNull(extensions, "extensions");
        this.middlewares = Objects.requireNonNull(middlewares, "middlewares");
        this.guardrails = Objects.requireNonNull(guardrails, "guardrails");
        this.promptSections = Objects.requireNonNull(promptSections, "promptSections");
        this.skillCatalog = Objects.requireNonNull(skillCatalog, "skillCatalog");
        this.mcpExtension = Objects.requireNonNull(mcpExtension, "mcpExtension");
        RuntimeConfig initial = RuntimeConfig.from(properties, demoProperties);
        DemoCredentialResolver.RouteScopedCredentials initialCredentials =
                credentialResolver.prepare(initial, null, false);
        ProviderRegistry initialRegistry = buildProviderRegistry(initialCredentials);
        AgentRuntime initialRuntime = buildRuntime(initial, initialCredentials, initialRegistry);
        credentialResolver.commit(initialCredentials);
        currentGeneration.set(new Generation(
                new RuntimeSnapshot(initial, initialCredentials, initialRegistry), initialRuntime));
    }

    /** Returns the current immutable runtime generation. */
    public AgentRuntime currentRuntime() {
        return currentGeneration.get().runtime();
    }

    /** Returns the current non-secret configuration snapshot. */
    public RuntimeConfig currentConfig() {
        return currentSnapshot().config();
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

    /** Returns the number of accepted runs which have not reached a terminal state. */
    public int activeRunCount() {
        return runRegistry.activeCount();
    }

    /** Creates a durable session in the default tenant/user partition. */
    public SessionSnapshot createSession(String title) {
        synchronized (lifecycleLock) {
            ensureOpen();
            String normalizedTitle = SessionTitle.createOrDefault(title).value();
            SessionKey key = SessionKey.of(UUID.randomUUID().toString());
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
        String id = requireId(sessionId, "sessionId");
        String normalizedTitle = SessionTitle.required(title).value();
        AgentSession session = session(id);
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
        ensureOpen();
        List<SessionSnapshot> result = new ArrayList<>();
        int offset = 0;
        while (true) {
            List<SessionSnapshot> page = sessionStore.listSessions(
                    SessionKey.DEFAULT_TENANT, SessionKey.DEFAULT_USER, SESSION_LIST_PAGE_SIZE, offset);
            result.addAll(page);
            if (page.size() < SESSION_LIST_PAGE_SIZE) {
                return List.copyOf(result);
            }
            offset += page.size();
        }
    }

    /** Returns a session facade from the current runtime generation. */
    public AgentSession session(String sessionId) {
        ensureOpen();
        return currentRuntime().getSession(SessionKey.of(requireId(sessionId, "sessionId")));
    }

    /** Switches a session tip after validating that the target belongs to the same durable tree. */
    public SessionSnapshot branch(String sessionId, String targetEntryId) {
        String target = requireId(targetEntryId, "targetEntryId");
        AgentSession session = session(sessionId);
        if (session.tree().findEntry(target).isEmpty()) {
            throw new DemoNotFoundException("Session entry not found: " + target);
        }
        return session.branch(target);
    }

    /** Deletes an idle session and its durable tree, rejecting active work with a conflict. */
    public void deleteSession(String sessionId) {
        synchronized (lifecycleLock) {
            ensureOpen();
            SessionKey key = SessionKey.of(requireId(sessionId, "sessionId"));
            if (sessionStore.findSession(key).isEmpty()) {
                throw new DemoNotFoundException("Session not found: " + key.sessionId());
            }
            ensureSessionIdle(key);
            currentRuntime().deleteSession(key);
            runRegistry.removeSession(key.sessionId());
        }
    }

    /** Starts one serial run and gives a default-titled session a useful truncated title. */
    public AgentRun startRun(String sessionId, String text, String operationKey) {
        String prompt = requireText(text, "text", 20_000);
        String key = normalizeOperationKey(operationKey);
        synchronized (lifecycleLock) {
            ensureOpen();
            AgentSession session = session(sessionId);
            AgentRun run = session.prompt(UserMessage.text(prompt), key);
            runRegistry.register(run);
            SessionTitleUpdater.updateIfDefault(session, sessionStore, prompt);
            return run;
        }
    }

    /** Finds an active or recently completed run for reconnectable SSE replay. */
    public AgentRun requireRun(String runId) {
        return runRegistry.require(requireId(runId, "runId"));
    }

    /** Returns the active run id for a session, or {@code null} when it is idle. */
    public String activeRunId(String sessionId) {
        return runRegistry.activeRunId(sessionId);
    }

    /** Queues inner-loop steering only while the addressed run is still active. */
    public void steer(String runId, String text) {
        String message = requireText(text, "text", 20_000);
        AgentRun run = runRegistry.requireActive(requireId(runId, "runId"));
        session(run.sessionId()).steer(message);
    }

    /** Queues outer-loop follow-up only while the addressed run is still active. */
    public void followUp(String runId, String text) {
        String message = requireText(text, "text", 20_000);
        AgentRun run = runRegistry.requireActive(requireId(runId, "runId"));
        session(run.sessionId()).followUp(message);
    }

    /** Requests cooperative cancellation; repeated abort requests are harmless. */
    public void abort(String runId, String reason) {
        AgentRun run = requireRun(runId);
        String normalizedReason = reason == null || reason.isBlank() ? "Cancelled by demo client" : reason.trim();
        if (normalizedReason.length() > 500) {
            throw new IllegalArgumentException("reason is too long");
        }
        run.abort(normalizedReason);
    }

    /**
     * Validates and atomically swaps runtime configuration while preserving the shared session store.
     *
     * <p>The new runtime is built before the old one is closed. Credential material is applied only
     * after a successful build and is never part of the returned configuration value.
     */
    public RuntimeConfig updateConfig(RuntimeConfigUpdate update) {
        Objects.requireNonNull(update, "update");
        synchronized (lifecycleLock) {
            ensureOpen();
            runRegistry.ensureNoActiveRuns();
            RuntimeConfig candidate = RuntimeRouteFactory.mergedConfig(currentConfig(), update);
            // Validate the complete internal endpoint while preserving the public base URL.
            RuntimeRouteFactory.modelRef(candidate);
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

    /** Closes the current generation and all active work, but not the host-owned DataSource. */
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
        AgentRuntime.Builder builder = AgentRuntime.builder()
                .model(RuntimeRouteFactory.modelRef(config))
                .providerRegistry(providerRegistry)
                .credentialResolver(credentials)
                .sessionStore(sessionStore)
                .systemPrompt(config.systemPrompt())
                .maxTurns(config.maxTurns())
                .toolExecutionMode(config.toolExecutionMode())
                .steeringMode(properties.getSteeringMode())
                .followUpMode(properties.getFollowUpMode())
                .thinkingLevel(config.thinkingLevel())
                .compaction(RuntimeRouteFactory.contextBudget(properties), new DefaultCompactionStrategy());
        Map<String, AgentTool> discovered = new LinkedHashMap<>();
        agentTools.orderedStream().forEach(tool -> registerDiscovered(discovered, tool));
        toolScanner.tools().forEach(tool -> registerDiscovered(discovered, tool));
        discovered.values().forEach(builder::tool);
        extensions.orderedStream().forEach(builder::extension);
        middlewares.orderedStream().forEach(builder::middleware);
        guardrails.orderedStream().forEach(builder::guardrail);
        promptSections.orderedStream().forEach(builder::promptSection);
        return builder.build();
    }

    /** Registers one discovered tool while rejecting accidental duplicate contracts. */
    private static void registerDiscovered(Map<String, AgentTool> discovered, AgentTool tool) {
        String name = tool.definition().name();
        AgentTool previous = discovered.putIfAbsent(name, tool);
        if (previous != null && previous != tool) {
            throw new IllegalArgumentException("Duplicate tool name: " + name);
        }
    }

    /** Rejects deletion or branching through the session's own active-run boundary. */
    private void ensureSessionIdle(SessionKey key) {
        String activeRunId = activeRunId(key.sessionId());
        if (activeRunId != null) {
            throw new SessionBusyException(key.sessionId());
        }
        currentRuntime().getSession(key).activeRun().ifPresent(run -> {
            throw new SessionBusyException(key.sessionId());
        });
    }

    /** Rejects use after application shutdown. */
    private void ensureOpen() {
        if (closed) {
            throw new IllegalStateException("Demo runtime manager is closed");
        }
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

    /** Pairs a published snapshot with its generation's runtime handle. */
    private record Generation(RuntimeSnapshot snapshot, AgentRuntime runtime) {
        /** Rejects incomplete generations. */
        private Generation {
            Objects.requireNonNull(snapshot, "snapshot");
            Objects.requireNonNull(runtime, "runtime");
        }
    }
}
