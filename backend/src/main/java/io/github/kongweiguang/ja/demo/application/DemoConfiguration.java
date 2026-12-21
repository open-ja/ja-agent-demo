/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.agent.application.AgentRuntime;
import io.github.kongweiguang.ja.agent.domain.context.PromptSection;
import io.github.kongweiguang.ja.agent.domain.extension.AgentExtension;
import io.github.kongweiguang.ja.agent.domain.middleware.AgentMiddleware;
import io.github.kongweiguang.ja.agent.domain.middleware.ToolGuardrail;
import io.github.kongweiguang.ja.agent.domain.session.SessionStore;
import io.github.kongweiguang.ja.agent.domain.tool.AgentTool;
import io.github.kongweiguang.ja.ai.domain.spi.HttpTransport;
import io.github.kongweiguang.ja.ai.domain.spi.ModelProvider;
import io.github.kongweiguang.ja.ai.domain.spi.RetryPolicy;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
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
 * Demo composition root for JDBC persistence, classpath Skills, optional MCP, and runtime swaps.
 *
 * <p>Beans use the Starter's conditional extension points rather than modifying reusable modules.
 * The single AgentRuntime handle delegates to {@link DemoRuntimeManager}, which owns generation
 * replacement while the JDBC store and all session data remain shared.
 *
 * @author kongweiguang
 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(DemoProperties.class)
public class DemoConfiguration {
    private static final Logger LOGGER = LoggerFactory.getLogger(DemoConfiguration.class);
    private static final List<String> SKILL_NAMES = List.of("incident-triage", "java-backend-review");

    /** Installs the idempotent JDBC schema and overrides the Starter's default in-memory store. */
    @Bean
    public JdbcSessionStore jdbcSessionStore(DataSource dataSource) {
        JdbcSessionSchema.install(dataSource);
        return new JdbcSessionStore(dataSource);
    }

    /** Loads exactly the two packaged skills through the lazy classpath source. */
    @Bean
    public SkillCatalog skillCatalog() {
        return new SkillCatalog(new ClasspathSkillSource("classpath", "skills", SKILL_NAMES));
    }

    /** Contributes the skill directory and on-demand read_skill tool to every runtime generation. */
    @Bean
    public SkillsExtension skillsExtension(SkillCatalog skillCatalog) {
        return new SkillsExtension(skillCatalog);
    }

    /**
     * Creates optional MCP integrations without allowing a bad optional definition to prevent startup.
     *
     * <p>Connection failures are represented by McpExtension status snapshots; headers are never
     * logged or projected into demo configuration responses.
     */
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

    /** Creates the sole in-memory credential owner used by real provider generations. */
    @Bean
    public DemoCredentialResolver demoCredentialResolver(
            DemoProperties properties, Environment environment) {
        return new DemoCredentialResolver(properties, environment);
    }

    /** Registers the credential-free provider with the Starter-created ProviderRegistry. */
    @Bean
    public DemoSimulatedProvider demoSimulatedProvider() {
        return new DemoSimulatedProvider();
    }

    /** Creates the application coordinator after all optional extension ports are available. */
    @Bean(destroyMethod = "close")
    public DemoRuntimeManager demoRuntimeManager(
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
        return new DemoRuntimeManager(
                sessionStore,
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
                mcpExtension);
    }

    /**
     * Exposes the current generation to Spring without letting the Starter create a second runtime.
     *
     * <p>This startup handle satisfies the Starter's conditional boundary; it is not stable across
     * hot swaps, so application entry points must inject DemoRuntimeManager. Destruction remains
     * owned by the manager so a replaced generation is not closed twice by the container.
     */
    @Bean(destroyMethod = "")
    public AgentRuntime agentRuntime(DemoRuntimeManager manager) {
        return manager.currentRuntime();
    }
}
