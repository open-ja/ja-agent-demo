/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.application.AgentRuntime;
import io.github.kongweiguang.ja.agent.application.delivery.EventDelivery;
import io.github.kongweiguang.ja.agent.application.delivery.InMemoryLiveEventChannel;
import io.github.kongweiguang.ja.agent.domain.context.PromptSection;
import io.github.kongweiguang.ja.agent.domain.extension.AgentExtension;
import io.github.kongweiguang.ja.agent.domain.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.domain.middleware.ToolGuardrail;
import io.github.kongweiguang.ja.agent.domain.session.AgentStore;
import io.github.kongweiguang.ja.agent.domain.session.LiveEventChannel;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.agent.infrastructure.wire.AgentEventWireCodec;
import io.github.kongweiguang.ja.ai.domain.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.spi.RetryPolicy;
import io.github.kongweiguang.ja.ai.infrastructure.json.JacksonJsonCodec;
import io.github.kongweiguang.ja.demo.infrastructure.AuditMiddleware;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoBackendTools;
import io.github.kongweiguang.ja.demo.infrastructure.tools.DemoRefundLedger;
import io.github.kongweiguang.ja.mcp.application.McpExtension;
import io.github.kongweiguang.ja.mcp.domain.McpServerConfig;
import io.github.kongweiguang.ja.skills.application.SkillCatalog;
import io.github.kongweiguang.ja.skills.application.SkillsExtension;
import io.github.kongweiguang.ja.skills.infrastructure.ClasspathSkillSource;
import io.github.kongweiguang.ja.spring.autoconfigure.JaToolBeanScanner;
import io.github.kongweiguang.ja.spring.properties.JaAgentProperties;
import io.github.kongweiguang.ja.store.jdbc.JdbcSessionSchema;
import io.github.kongweiguang.ja.store.jdbc.JdbcSessionStore;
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
 * Clean-slate Ja 1.0 composition root for JDBC 10-table persistence, shared live event delivery,
 * Skills, optional MCP, and hot-swappable runtime generations.
 *
 * @author kongweiguang
 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(DemoProperties.class)
public class DemoConfiguration {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoConfiguration.class);
    private static final List<String> SKILL_NAMES = List.of("incident-triage", "java-backend-review");

    /** Installs the idempotent Ja 1.0 10-table schema and provides the unified {@link AgentStore}. */
    @Bean
    public JdbcSessionStore jdbcSessionStore(DataSource dataSource) {
        JdbcSessionSchema.install(dataSource);
        return new JdbcSessionStore(dataSource);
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

    /** Shared dual-cursor {@link EventDelivery} spanning runtime generations over the same store. */
    @Bean
    public EventDelivery eventDelivery(
            AgentStore agentStore,
            LiveEventChannel liveEventChannel,
            AgentEventWireCodec wireCodec) {
        return new EventDelivery(
                agentStore,
                liveEventChannel,
                wireCodec,
                EventDelivery.DEFAULT_SUBSCRIBER_BUFFER_SIZE,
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
            DataSource dataSource,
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
            AuditMiddleware auditMiddleware) {
        return new DemoRuntimeManager(
                agentStore,
                dataSource,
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
                auditMiddleware);
    }

    /** Exposes the startup generation without letting the Starter build a competing runtime. */
    @Bean(destroyMethod = "")
    public AgentRuntime agentRuntime(DemoRuntimeManager manager) {
        return manager.currentRuntime();
    }
}
