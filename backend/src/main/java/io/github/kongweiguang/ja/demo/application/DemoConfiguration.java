/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.AgentRuntime;
import io.github.kongweiguang.ja.agent.delivery.DefaultWireEventTranslator;
import io.github.kongweiguang.ja.agent.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.delivery.EventDeliveryOptions;
import io.github.kongweiguang.ja.agent.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.context.PromptSection;
import io.github.kongweiguang.ja.agent.extension.AgentExtension;
import io.github.kongweiguang.ja.agent.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.middleware.ToolGuardrail;
import io.github.kongweiguang.ja.agent.store.AgentStore;
import io.github.kongweiguang.ja.agent.delivery.LiveEventChannel;
import io.github.kongweiguang.ja.agent.tool.AgentTool;
import io.github.kongweiguang.ja.agent.tool.ToolOutputStore;
import io.github.kongweiguang.ja.agent.tool.search.ToolSearchOptions;
import io.github.kongweiguang.ja.agent.trace.ExecutionTraceBridge;
import io.github.kongweiguang.ja.agent.trace.OperationalMetrics;
import io.github.kongweiguang.ja.agent.delivery.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.ai.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.mcp.McpExtension;
import io.github.kongweiguang.ja.mcp.McpServerConfig;
import io.github.kongweiguang.ja.skills.SkillCatalog;
import io.github.kongweiguang.ja.skills.SkillsExtension;
import io.github.kongweiguang.ja.skills.source.ClasspathSkillSource;
import io.github.kongweiguang.ja.spring.actuator.JaHealthIndicator;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.starter.common.properties.JaProperties;
import io.github.kongweiguang.ja.starter.common.properties.JaSseProperties;
import io.github.kongweiguang.ja.starter.common.properties.JaStorageProperties;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;

/**
 * Clean-slate Ja 1.0 composition root delegating storage, inline JDBC attachments, and
 * {@code ToolOutputStore} wiring directly to the Ja Spring Boot Starter auto-configurations,
 * while contributing shared live event delivery, Skills, optional MCP, and hot-swappable runtime
 * generations.
 *
 * @author kongweiguang
 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(DemoProperties.class)
public class DemoConfiguration {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoConfiguration.class);
    private static final List<String> SKILL_NAMES = List.of("incident-triage", "java-backend-review");

    /**
     * Resolves the normalized lowercase effective storage mode from {@link JaStorageProperties}
     * and {@link DataSource} availability so health endpoints and {@link JaHealthIndicator} stay
     * consistent across {@code jdbc}, {@code local}, {@code ephemeral}, and {@code auto}.
     */
    public static String resolveEffectiveStorageMode(
            JaStorageProperties storageProperties, boolean hasDataSource) {
        JaStorageProperties.Mode mode = storageProperties == null
                ? JaStorageProperties.Mode.AUTO
                : storageProperties.getMode();
        if (mode == JaStorageProperties.Mode.AUTO) {
            return hasDataSource ? "jdbc" : "local";
        }
        return mode.name().toLowerCase(Locale.ROOT);
    }

    /** Shared transient live channel preserved across configuration hot swaps. */
    @Bean
    public LiveEventChannel liveEventChannel() {
        return new InMemoryLiveEventChannel();
    }

    /** Shared wire codec reused by the Starter SSE bridge and demo event delivery. */
    @Bean
    public AgentEventWireCodec agentEventWireCodec() {
        return new AgentEventWireCodec(new JacksonJsonCodec());
    }

    /**
     * Shared dual-cursor {@link EventDelivery} spanning runtime generations over the same store,
     * configured from {@code ja.agent.sse.*} properties and closed on shutdown to release the
     * coalesced catch-up scheduler.
     */
    @Bean(destroyMethod = "close")
    public EventDelivery eventDelivery(
            AgentStore agentStore,
            LiveEventChannel liveEventChannel,
            AgentEventWireCodec wireCodec,
            JaProperties properties) {
        JaSseProperties sse = properties.getSse();
        EventDeliveryOptions options = new EventDeliveryOptions(
                sse.getBufferSize(),
                EventDeliveryOptions.DEFAULT_REPLAY_PAGE_SIZE,
                sse.getJournalPollInterval(),
                sse.getHeartbeatInterval(),
                sse.getMaxTimeout());
        return new EventDelivery(
                agentStore,
                agentStore,
                liveEventChannel,
                new DefaultWireEventTranslator(wireCodec),
                options,
                Math.max(1L, System.currentTimeMillis()));
    }

    /** Loads the two packaged skills through the lazy classpath source. */
    @Bean
    public SkillCatalog skillCatalog() {
        return new SkillCatalog(new ClasspathSkillSource("classpath", "skills", SKILL_NAMES));
    }

    /** Contributes the skill directory and on-demand {@code read_skill} tool to every generation. */
    @Bean
    public SkillsExtension skillsExtension(SkillCatalog skillCatalog) {
        return new SkillsExtension(skillCatalog);
    }

    /** Creates optional MCP integrations without letting an invalid entry block startup. */
    @Bean(destroyMethod = "close")
    public McpExtension mcpExtension(DemoProperties properties) {
        List<McpServerConfig> configs = new ArrayList<>();
        for (DemoProperties.McpServerProperties server : properties.getMcpServers()) {
            try {
                configs.add(McpServerConfig.builder(server.getId(), server.getEndpoint())
                        .headers(server.getHeaders())
                        .timeout(server.getTimeout())
                        .requiresApproval(server.isRequiresApproval())
                        .toolPrefix(server.getToolPrefix())
                        .deferTools(server.isDeferTools())
                        .trustReadOnlyAnnotations(server.isTrustReadOnlyAnnotations())
                        .build());
            } catch (RuntimeException error) {
                LOGGER.warn("Ignoring invalid optional MCP server definition: {}",
                        error.getClass().getSimpleName());
            }
        }
        return new McpExtension(configs);
    }

    /** Creates the sole in-memory credential resolver bound to active provider routes. */
    @Bean
    public DemoCredentialResolver demoCredentialResolver(
            DemoProperties properties, Environment environment) {
        return new DemoCredentialResolver(properties, environment);
    }

    /** Registers the credential-free simulated provider. */
    @Bean
    public DemoSimulatedProvider demoSimulatedProvider() {
        return new DemoSimulatedProvider();
    }

    /** Creates the single application coordinator owning runtime generations and profile registry. */
    @Bean(destroyMethod = "close")
    public DemoRuntimeManager demoRuntimeManager(
            AgentStore agentStore,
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
            ObjectProvider<OperationalMetrics> operationalMetrics,
            ObjectProvider<ExecutionTraceBridge> traceBridge,
            ObjectProvider<ToolOutputStore> toolOutputStore,
            ObjectProvider<ToolSearchOptions> toolSearchOptions) {
        return new DemoRuntimeManager(
                agentStore,
                liveEventChannel,
                eventDelivery,
                httpTransport,
                retryPolicy,
                modelProviders,
                credentialResolver,
                properties,
                demoProperties,
                toolScanner,
                applicationContext,
                agentTools,
                extensions,
                middlewares,
                guardrails,
                promptSections,
                skillCatalog,
                mcpExtension,
                backendTools,
                refundLedger,
                auditMiddleware,
                operationalMetrics,
                traceBridge,
                toolOutputStore.getIfAvailable(),
                toolSearchOptions.getIfAvailable(ToolSearchOptions::disabled));
    }

    /** Exposes the startup generation without letting the Starter build a competing runtime. */
    @Bean(destroyMethod = "")
    public AgentRuntime agentRuntime(DemoRuntimeManager manager) {
        return manager.currentRuntime();
    }

    /**
     * Tracks the live hot-swappable runtime via supplier so {@code /actuator/health} remains UP
     * after configuration swaps close the startup generation, reporting the effective normalized
     * storage mode and probing JDBC only when active mode is {@code jdbc}.
     */
    @Bean
    public JaHealthIndicator jaHealthIndicator(
            DemoRuntimeManager manager,
            ObjectProvider<DataSource> dataSourceProvider,
            JaStorageProperties storageProperties) {
        DataSource dataSource = dataSourceProvider.getIfAvailable();
        String effectiveMode = resolveEffectiveStorageMode(storageProperties, dataSource != null);
        DataSource probeDataSource = "jdbc".equals(effectiveMode) ? dataSource : null;
        return new JaHealthIndicator(
                manager::currentRuntime,
                effectiveMode,
                manager.currentRuntime().autoRecovery(),
                probeDataSource);
    }
}
