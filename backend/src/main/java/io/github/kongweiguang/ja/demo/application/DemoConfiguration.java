/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.AgentRuntime;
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
import io.github.kongweiguang.ja.agent.mcp.McpExtension;
import io.github.kongweiguang.ja.agent.mcp.McpServerConfig;
import io.github.kongweiguang.ja.agent.skills.SkillCatalog;
import io.github.kongweiguang.ja.agent.skills.SkillsExtension;
import io.github.kongweiguang.ja.agent.skills.source.ClasspathSkillSource;
import io.github.kongweiguang.ja.agent.spring.actuator.JaAgentHealthIndicator;
import io.github.kongweiguang.ja.agent.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.agent.spring.properties.JaAgentProperties;
import io.github.kongweiguang.ja.agent.store.jdbc.JdbcAgentSchema;
import io.github.kongweiguang.ja.agent.store.jdbc.JdbcAgentStore;
import java.util.ArrayList;
import java.util.List;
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
 * Clean-slate Ja 1.0 composition root for JDBC 11-table persistence ({@code ja_schema_version}
 * plus 10 store tables), shared live event delivery, Skills, optional MCP, and hot-swappable
 * runtime generations.
 *
 * @author kongweiguang
 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(DemoProperties.class)
public class DemoConfiguration {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoConfiguration.class);
    private static final List<String> SKILL_NAMES = List.of("incident-triage", "java-backend-review");

    /** Installs the idempotent Ja 1.0 11-table schema and provides the unified {@link AgentStore}. */
    @Bean
    public JdbcAgentStore jdbcAgentStore(DataSource dataSource) {
        JdbcAgentSchema.install(dataSource);
        return new JdbcAgentStore(dataSource);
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
            JaAgentProperties properties) {
        JaAgentProperties.SseProperties sse = properties.getSse();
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
                wireCodec,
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
                configs.add(new McpServerConfig(
                        server.getId(),
                        server.getEndpoint(),
                        server.getHeaders(),
                        server.getTimeout(),
                        server.isRequiresApproval(),
                        server.getToolPrefix()));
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
            McpExtension mcpExtension,
            DemoBackendTools backendTools,
            DemoRefundLedger refundLedger,
            AuditMiddleware auditMiddleware,
            ObjectProvider<OperationalMetrics> operationalMetrics,
            ObjectProvider<ExecutionTraceBridge> traceBridge) {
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
                traceBridge);
    }

    /** Exposes the startup generation without letting the Starter build a competing runtime. */
    @Bean(destroyMethod = "")
    public AgentRuntime agentRuntime(DemoRuntimeManager manager) {
        return manager.currentRuntime();
    }

    /**
     * Tracks the live hot-swappable runtime via supplier so {@code /actuator/health} remains UP
     * after configuration swaps close the startup generation.
     */
    @Bean
    public JaAgentHealthIndicator jaAgentHealthIndicator(
            DemoRuntimeManager manager, DataSource dataSource) {
        return new JaAgentHealthIndicator(
                manager::currentRuntime,
                JaAgentProperties.StoreType.JDBC.name(),
                manager.currentRuntime().autoRecovery(),
                dataSource);
    }
}
