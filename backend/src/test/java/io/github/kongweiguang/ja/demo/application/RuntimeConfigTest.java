/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.agent.spring.properties.JaAgentProperties;
import io.github.kongweiguang.ja.ai.model.ModelApi;
import org.junit.jupiter.api.Test;

/**
 * Verifies protocol-aware environment defaults and zero-config Magpie fallback for public routes.
 *
 * @author kongweiguang
 */
class RuntimeConfigTest {

    /** P1-06: blank provider/model/base-url plus OpenAI Chat selects the coherent Magpie preset. */
    @Test
    void blankOpenAiCompletionsConfigurationSelectsMagpiePreset() {
        JaAgentProperties properties = new JaAgentProperties();
        properties.getModel().setProvider("");
        properties.getModel().setName("");
        properties.getModel().setBaseUrl("");
        DemoProperties demoProperties = new DemoProperties();
        demoProperties.setMode(RuntimeConfig.LIVE_MODE);

        RuntimeConfig config = RuntimeConfig.from(properties, demoProperties);

        assertThat(config.provider()).isEqualTo("magpie");
        assertThat(config.api()).isEqualTo(ModelApi.OPENAI_COMPLETIONS);
        assertThat(config.model()).isEqualTo(RuntimeConfig.DEFAULT_MAGPIE_MODEL);
        assertThat(config.endpoint()).isEqualTo(RuntimeConfig.DEFAULT_MAGPIE_ENDPOINT);
        assertThat(config.credentialId()).isEqualTo("MAGPIE_API_KEY");
    }

    /** P1-06: explicitly selecting Anthropic with blank fields resolves Anthropic defaults, not Magpie. */
    @Test
    void blankAnthropicMessagesConfigurationSelectsAnthropicDefaults() {
        JaAgentProperties properties = new JaAgentProperties();
        properties.getModel().setApi(ModelApi.ANTHROPIC_MESSAGES);
        properties.getModel().setProvider("");
        properties.getModel().setName("");
        properties.getModel().setBaseUrl("");
        DemoProperties demoProperties = new DemoProperties();
        demoProperties.setMode(RuntimeConfig.LIVE_MODE);

        RuntimeConfig config = RuntimeConfig.from(properties, demoProperties);

        assertThat(config.provider()).isEqualTo("anthropic");
        assertThat(config.api()).isEqualTo(ModelApi.ANTHROPIC_MESSAGES);
        assertThat(config.model()).isEqualTo("claude-sonnet-4-5");
        assertThat(config.endpoint()).isEqualTo("https://api.anthropic.com/v1");
        assertThat(config.credentialId()).isEqualTo("ANTHROPIC_API_KEY");
    }

    /** P1-06: deepseek + anthropic-messages blank endpoint resolves to DeepSeek Anthropic base. */
    @Test
    void deepSeekAnthropicBlankBaseUsesDeepSeekAnthropicEndpoint() {
        JaAgentProperties properties = new JaAgentProperties();
        properties.getModel().setApi(ModelApi.ANTHROPIC_MESSAGES);
        properties.getModel().setProvider("deepseek");
        properties.getModel().setName("deepseek-chat");
        properties.getModel().setBaseUrl("");
        DemoProperties demoProperties = new DemoProperties();
        demoProperties.setMode(RuntimeConfig.LIVE_MODE);

        RuntimeConfig config = RuntimeConfig.from(properties, demoProperties);

        assertThat(config.endpoint()).isEqualTo("https://api.deepseek.com/anthropic");
    }

    /** P0-04/P1-06: canonical endpoints map per provider/protocol and unknown providers fail fast. */
    @Test
    void defaultEndpointMapsCanonicalProvidersAndRejectsUnknownProviders() {
        assertThat(RuntimeConfig.defaultEndpoint("magpie", ModelApi.OPENAI_COMPLETIONS))
                .isEqualTo(RuntimeConfig.DEFAULT_MAGPIE_ENDPOINT);
        assertThat(RuntimeConfig.defaultEndpoint("ollama", ModelApi.OPENAI_COMPLETIONS))
                .isEqualTo(RuntimeConfig.DEFAULT_OLLAMA_ENDPOINT);
        assertThat(RuntimeConfig.defaultEndpoint("deepseek", ModelApi.ANTHROPIC_MESSAGES))
                .isEqualTo("https://api.deepseek.com/anthropic");
        assertThat(RuntimeConfig.defaultEndpoint("deepseek", ModelApi.OPENAI_COMPLETIONS))
                .isEqualTo("https://api.deepseek.com/v1");
        assertThat(RuntimeConfig.defaultEndpoint("openai", ModelApi.OPENAI_COMPLETIONS))
                .isEqualTo("https://api.openai.com/v1");
        assertThat(RuntimeConfig.defaultEndpoint("openai", ModelApi.OPENAI_RESPONSES))
                .isEqualTo("https://api.openai.com/v1");
        assertThat(RuntimeConfig.defaultEndpoint("anthropic", ModelApi.ANTHROPIC_MESSAGES))
                .isEqualTo("https://api.anthropic.com/v1");
        assertThat(RuntimeConfig.defaultEndpoint("google", ModelApi.GOOGLE_GEMINI))
                .isEqualTo("https://generativelanguage.googleapis.com/v1beta");
        assertThat(RuntimeConfig.defaultEndpoint("gemini", ModelApi.GOOGLE_GEMINI))
                .isEqualTo("https://generativelanguage.googleapis.com/v1beta");
        assertThatThrownBy(() -> RuntimeConfig.defaultEndpoint(
                "custom-provider", ModelApi.OPENAI_COMPLETIONS))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("Base URL is required for custom provider: custom-provider");
    }
}
