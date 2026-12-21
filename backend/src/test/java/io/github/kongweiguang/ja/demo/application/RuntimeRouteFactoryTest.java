/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.ai.domain.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.domain.model.MediaModality;
import io.github.kongweiguang.ja.ai.domain.model.ModelApi;
import io.github.kongweiguang.ja.ai.domain.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.domain.tool.ToolExecutionMode;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * Verifies demo and live routes declare explicit multimodal and structured-output capabilities.
 *
 * @author kongweiguang
 */
class RuntimeRouteFactoryTest {

    /** Demo route declares full tools, native schema, all modalities, and default limits. */
    @Test
    void demoRouteDeclaresFullCapabilities() {
        ModelRef model = RuntimeRouteFactory.modelRef(RuntimeConfig.demo());
        ModelCapabilities capabilities = model.capabilities();

        assertThat(model.api()).isEqualTo("demo-sim");
        assertThat(capabilities.tools()).isTrue();
        assertThat(capabilities.nativeJsonSchema()).isTrue();
        assertThat(capabilities.nativeJsonSchemaWithTools()).isTrue();
        assertThat(capabilities.namedToolChoice()).isTrue();
        assertThat(capabilities.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT);
        assertThat(capabilities.allowedMimeTypes())
                .containsAll(AttachmentLimits.defaults().allowedMimeTypes());
        assertThat(capabilities.attachmentLimits()).isEqualTo(AttachmentLimits.defaults());
    }

    /** Local OpenAI-compatible gateways keep tools but leave native JSON Schema off for tool fallback. */
    @Test
    void openAiCompatibleGatewayUsesToolFallbackCapabilities() {
        ModelRef model = RuntimeRouteFactory.modelRef(live(
                "magpie",
                ModelApi.OPENAI_COMPLETIONS,
                "auto/deepseek-v4.1-flash",
                "http://127.0.0.1:3425/v1"));
        ModelCapabilities capabilities = model.capabilities();

        assertThat(model.endpoint().toString())
                .isEqualTo("http://127.0.0.1:3425/v1/chat/completions");
        assertThat(capabilities.tools()).isTrue();
        assertThat(capabilities.namedToolChoice()).isTrue();
        assertThat(capabilities.nativeJsonSchema()).isFalse();
        assertThat(capabilities.nativeJsonSchemaWithTools()).isFalse();
        assertThat(capabilities.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT);
        assertThat(capabilities.allowedMimeTypes())
                .containsAll(AttachmentLimits.defaults().allowedMimeTypes());
    }

    /** Official OpenAI routes keep native strict schema while other live routes remain conservative. */
    @Test
    void officialOpenAiRouteEnablesNativeSchemaAndAnthropicKeepsFallback() {
        ModelCapabilities openAi = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_RESPONSES,
                "gpt-4.1-mini",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(openAi.tools()).isTrue();
        assertThat(openAi.namedToolChoice()).isTrue();
        assertThat(openAi.nativeJsonSchema()).isTrue();
        assertThat(openAi.nativeJsonSchemaWithTools()).isTrue();
        assertThat(openAi.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT);

        ModelCapabilities anthropic = RuntimeRouteFactory.modelRef(live(
                "anthropic",
                ModelApi.ANTHROPIC_MESSAGES,
                "claude-3-5-sonnet-latest",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(anthropic.tools()).isTrue();
        assertThat(anthropic.namedToolChoice()).isTrue();
        assertThat(anthropic.nativeJsonSchema()).isFalse();
        assertThat(anthropic.inputModalities()).isEqualTo(Set.of(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT));
        assertThat(anthropic.allowedMimeTypes())
                .containsAll(AttachmentLimits.defaults().allowedMimeTypes());
    }

    /** Builds one live runtime config bound to the supplied route. */
    private static RuntimeConfig live(String provider, String api, String model, String endpoint) {
        return new RuntimeConfig(
                RuntimeConfig.LIVE_MODE,
                provider,
                api,
                model,
                endpoint,
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                RuntimeConfig.defaultCredentialId(provider));
    }
}
