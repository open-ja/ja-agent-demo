/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.github.kongweiguang.ja.ai.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.ModelApi;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * Verifies the explicit route+model capability matrix across demo, verified official origins,
 * unknown models, arbitrary gateways, and route-scoped overrides.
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

    /**
     * DeepSeek official origin and configured Magpie origin receive conservative truthful defaults:
     * tools and text documents only, no image, no PDF, no native schema, no forced tool choice.
     */
    @Test
    void deepSeekAndMagpieUseConservativeCapabilities() {
        ModelRef deepseek = RuntimeRouteFactory.modelRef(live(
                "deepseek",
                ModelApi.OPENAI_COMPLETIONS,
                "deepseek-chat",
                "https://api.deepseek.com/chat/completions"));
        ModelCapabilities deepseekCaps = deepseek.capabilities();

        assertThat(deepseekCaps.tools()).isTrue();
        assertThat(deepseekCaps.namedToolChoice()).isFalse();
        assertThat(deepseekCaps.nativeJsonSchema()).isFalse();
        assertThat(deepseekCaps.nativeJsonSchemaWithTools()).isFalse();
        assertThat(deepseekCaps.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.TEXT_DOCUMENT);
        assertThat(deepseekCaps.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(deepseekCaps.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(deepseekCaps.allowedMimeTypes()).containsExactlyInAnyOrder(
                "text/plain", "text/markdown", "text/csv", "application/json");
        assertThat(deepseekCaps.allowedMimeTypes()).doesNotContain(
                "application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif");

        ModelRef magpie = RuntimeRouteFactory.modelRef(live(
                "magpie",
                ModelApi.OPENAI_COMPLETIONS,
                "auto/deepseek-v4.1-flash",
                "http://127.0.0.1:3425/v1"));
        ModelCapabilities magpieCaps = magpie.capabilities();

        assertThat(magpie.endpoint().toString())
                .isEqualTo("http://127.0.0.1:3425/v1/chat/completions");
        assertThat(magpieCaps.tools()).isTrue();
        assertThat(magpieCaps.namedToolChoice()).isFalse();
        assertThat(magpieCaps.nativeJsonSchema()).isFalse();
        assertThat(magpieCaps.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.TEXT_DOCUMENT);
        assertThat(magpieCaps.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(magpieCaps.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(magpieCaps.allowedMimeTypes()).containsExactlyInAnyOrder(
                "text/plain", "text/markdown", "text/csv", "application/json");
        assertThat(magpieCaps.allowedMimeTypes()).doesNotContain(
                "application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif");
    }

    /** Verified OpenAI multimodal models on the official origin advertise full capabilities. */
    @Test
    void verifiedOpenAiMultimodalModelsAdvertiseFullCapabilities() {
        // gpt-4o on official origin: image + PDF + native schema + named tool choice.
        ModelCapabilities openAiGpt4o = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_RESPONSES,
                "gpt-4o",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(openAiGpt4o.tools()).isTrue();
        assertThat(openAiGpt4o.namedToolChoice()).isTrue();
        assertThat(openAiGpt4o.nativeJsonSchema()).isTrue();
        assertThat(openAiGpt4o.nativeJsonSchemaWithTools()).isTrue();
        assertThat(openAiGpt4o.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT);

        // gpt-4.1-mini on official origin: image + schema + namedToolChoice true (P1-07 regression).
        ModelCapabilities gpt41Mini = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_RESPONSES,
                "gpt-4.1-mini",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(gpt41Mini.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(gpt41Mini.nativeJsonSchema()).isTrue();
        assertThat(gpt41Mini.namedToolChoice()).isTrue();
    }

    /** Verified Anthropic Claude multimodal models on the official origin advertise image+PDF. */
    @Test
    void verifiedAnthropicMultimodalModelsAdvertiseImageAndPdf() {
        // claude-3-5-sonnet on official origin: image + PDF + namedToolChoice, no native schema.
        ModelCapabilities anthropic = RuntimeRouteFactory.modelRef(live(
                "anthropic",
                ModelApi.ANTHROPIC_MESSAGES,
                "claude-3-5-sonnet-latest",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(anthropic.tools()).isTrue();
        assertThat(anthropic.nativeJsonSchema()).isFalse();
        assertThat(anthropic.namedToolChoice()).isTrue();
        assertThat(anthropic.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.IMAGE,
                MediaModality.PDF,
                MediaModality.TEXT_DOCUMENT);

        // claude-sonnet-4-5 on official origin: image + PDF + namedToolChoice true (P1-07 regression).
        ModelCapabilities sonnet45 = RuntimeRouteFactory.modelRef(live(
                "anthropic",
                ModelApi.ANTHROPIC_MESSAGES,
                "claude-sonnet-4-5",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(sonnet45.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(sonnet45.supportsModality(MediaModality.PDF)).isTrue();
        assertThat(sonnet45.namedToolChoice()).isTrue();
    }

    /** Unknown model on the official OpenAI origin stays strictly conservative (P1-07). */
    @Test
    void unknownModelOnOfficialOpenAiOriginStaysConservative() {
        ModelCapabilities unknown = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_RESPONSES,
                "unknown-model-x",
                "https://api.openai.com/v1/responses")).capabilities();

        assertThat(unknown.tools()).isTrue();
        assertThat(unknown.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(unknown.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(unknown.nativeJsonSchema()).isFalse();
        assertThat(unknown.nativeJsonSchemaWithTools()).isFalse();
        assertThat(unknown.namedToolChoice()).isFalse();
        assertThat(unknown.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.TEXT_DOCUMENT);
    }

    /** Unknown model on the official Anthropic origin stays strictly conservative. */
    @Test
    void unknownModelOnOfficialAnthropicOriginStaysConservative() {
        ModelCapabilities unknown = RuntimeRouteFactory.modelRef(live(
                "anthropic",
                ModelApi.ANTHROPIC_MESSAGES,
                "unknown-claude-x",
                "https://api.anthropic.com/v1/messages")).capabilities();

        assertThat(unknown.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(unknown.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(unknown.nativeJsonSchema()).isFalse();
        assertThat(unknown.namedToolChoice()).isFalse();
    }

    /**
     * Arbitrary custom gateways never inherit multimodal or native-schema capabilities, even when
     * the model is named like a known multimodal family (P1-07).
     */
    @Test
    void unknownCustomGatewayStaysConservative() {
        ModelCapabilities custom = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "some-random-model",
                "https://gateway.example.com/v1/chat/completions")).capabilities();

        assertThat(custom.tools()).isTrue();
        assertThat(custom.namedToolChoice()).isFalse();
        assertThat(custom.nativeJsonSchema()).isFalse();
        assertThat(custom.nativeJsonSchemaWithTools()).isFalse();
        assertThat(custom.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT,
                MediaModality.TEXT_DOCUMENT);
        assertThat(custom.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(custom.supportsModality(MediaModality.PDF)).isFalse();
    }

    /** A gateway named gpt-4o on an untrusted origin still gets conservative defaults (P1-07). */
    @Test
    void gpt4oOnUntrustedGatewayStaysConservative() {
        ModelCapabilities untrusted = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_COMPLETIONS,
                "gpt-4o",
                "https://untrusted-gateway.example/v1/chat/completions")).capabilities();

        assertThat(untrusted.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(untrusted.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(untrusted.nativeJsonSchema()).isFalse();
        assertThat(untrusted.namedToolChoice()).isFalse();
    }

    /** Explicit capability overrides in DemoProperties take precedence over defaults. */
    @Test
    void explicitCapabilityOverridesTakePrecedence() {
        DemoProperties properties = new DemoProperties();
        DemoProperties.CapabilityOverride override = new DemoProperties.CapabilityOverride();
        override.setProvider("custom-provider");
        override.setModelPrefix("some-random");
        override.setImage(true);
        override.setPdf(true);
        override.setToolChoice(true);
        properties.setCapabilityOverrides(List.of(override));

        ModelCapabilities custom = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "some-random-model",
                "https://gateway.example.com/v1/chat/completions"), properties).capabilities();

        assertThat(custom.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(custom.supportsModality(MediaModality.PDF)).isTrue();
        assertThat(custom.namedToolChoice()).isTrue();
    }

    /** TEXT_DOCUMENT excludes application/pdf and text-only overrides stay strictly empty. */
    @Test
    void mimeTypesStrictlyMatchDeclaredModalities() {
        assertThat(RuntimeRouteFactory.mimeTypesFor(Set.of(MediaModality.TEXT))).isEmpty();
        assertThat(RuntimeRouteFactory.mimeTypesFor(Set.of(MediaModality.TEXT, MediaModality.TEXT_DOCUMENT)))
                .containsExactlyInAnyOrder("text/plain", "text/markdown", "text/csv", "application/json")
                .doesNotContain("application/pdf");

        DemoProperties textDocProps = new DemoProperties();
        DemoProperties.CapabilityOverride textDocOnly = new DemoProperties.CapabilityOverride();
        textDocOnly.setProvider("custom-provider");
        textDocOnly.setModelPrefix("doc-only");
        textDocOnly.setTextDocument(true);
        textDocOnly.setPdf(false);
        textDocOnly.setImage(false);
        textDocProps.setCapabilityOverrides(List.of(textDocOnly));

        ModelCapabilities docOnlyCaps = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "doc-only-model",
                "https://gateway.example.com/v1/chat/completions"), textDocProps).capabilities();
        assertThat(docOnlyCaps.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT, MediaModality.TEXT_DOCUMENT);
        assertThat(docOnlyCaps.allowedMimeTypes())
                .containsExactlyInAnyOrder("text/plain", "text/markdown", "text/csv", "application/json")
                .doesNotContain("application/pdf", "image/png");

        DemoProperties textOnlyProps = new DemoProperties();
        DemoProperties.CapabilityOverride textOnly = new DemoProperties.CapabilityOverride();
        textOnly.setProvider("custom-provider");
        textOnly.setModelPrefix("text-only");
        textOnly.setTextDocument(false);
        textOnly.setPdf(false);
        textOnly.setImage(false);
        textOnlyProps.setCapabilityOverrides(List.of(textOnly));

        ModelCapabilities textOnlyCaps = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "text-only-model",
                "https://gateway.example.com/v1/chat/completions"), textOnlyProps).capabilities();
        assertThat(textOnlyCaps.inputModalities()).containsExactly(MediaModality.TEXT);
        assertThat(textOnlyCaps.allowedMimeTypes()).isEmpty();
    }

    /** Local Magpie override enables image/PDF/textDocument on port 3425 only, across OpenAI APIs. */
    @Test
    void localMagpieOverrideEnablesMultimodalWithoutAffectingOtherOrigins() {
        DemoProperties properties = new DemoProperties();
        DemoProperties.CapabilityOverride magpieOverride = new DemoProperties.CapabilityOverride();
        magpieOverride.setProvider("magpie");
        magpieOverride.setOrigin("http://127.0.0.1:3425");
        magpieOverride.setTools(true);
        magpieOverride.setImage(true);
        magpieOverride.setPdf(true);
        magpieOverride.setTextDocument(true);
        magpieOverride.setToolChoice(true);
        properties.setCapabilityOverrides(List.of(magpieOverride));

        ModelCapabilities completionsCaps = RuntimeRouteFactory.modelRef(live(
                "magpie",
                ModelApi.OPENAI_COMPLETIONS,
                "auto/deepseek-v4.1-flash",
                "http://127.0.0.1:3425/v1"), properties).capabilities();
        assertThat(completionsCaps.inputModalities()).containsExactlyInAnyOrder(
                MediaModality.TEXT, MediaModality.IMAGE, MediaModality.PDF, MediaModality.TEXT_DOCUMENT);
        assertThat(completionsCaps.allowedMimeTypes()).containsExactlyInAnyOrder(
                "image/png", "image/jpeg", "image/webp", "image/gif",
                "application/pdf",
                "text/plain", "text/markdown", "text/csv", "application/json");
        assertThat(completionsCaps.namedToolChoice()).isTrue();

        ModelCapabilities responsesCaps = RuntimeRouteFactory.modelRef(live(
                "magpie",
                ModelApi.OPENAI_RESPONSES,
                "auto/deepseek-v4.1-flash",
                "http://127.0.0.1:3425/v1"), properties).capabilities();
        assertThat(responsesCaps.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(responsesCaps.supportsModality(MediaModality.PDF)).isTrue();

        ModelCapabilities otherOriginCaps = RuntimeRouteFactory.modelRef(live(
                "magpie",
                ModelApi.OPENAI_COMPLETIONS,
                "auto/deepseek-v4.1-flash",
                "https://other-gateway.example.com/v1"), properties).capabilities();
        assertThat(otherOriginCaps.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(otherOriginCaps.supportsModality(MediaModality.PDF)).isFalse();
    }

    /**
     * Route-scoped CapabilityOverride matches ONLY its specified origin/provider/api (P1-07).
     * An override scoped to one gateway must not bleed onto a different gateway with the same
     * provider and model prefix.
     */
    @Test
    void routeScopedOverrideMatchesOnlyExactOrigin() {
        DemoProperties properties = new DemoProperties();
        DemoProperties.CapabilityOverride override = new DemoProperties.CapabilityOverride();
        override.setProvider("custom-provider");
        override.setApi(ModelApi.OPENAI_COMPLETIONS);
        override.setOrigin("https://gateway-a.example.com:443");
        override.setModelPrefix("some-random");
        override.setImage(true);
        override.setPdf(true);
        override.setToolChoice(true);
        properties.setCapabilityOverrides(List.of(override));

        // Matching origin: override applies.
        ModelCapabilities matching = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "some-random-model",
                "https://gateway-a.example.com/v1/chat/completions"), properties).capabilities();
        assertThat(matching.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(matching.namedToolChoice()).isTrue();

        // Different origin, same provider+model: override must NOT apply.
        ModelCapabilities differentOrigin = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "some-random-model",
                "https://gateway-b.example.com/v1/chat/completions"), properties).capabilities();
        assertThat(differentOrigin.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(differentOrigin.namedToolChoice()).isFalse();

        // Different API, same origin+provider: override must NOT apply.
        ModelCapabilities differentApi = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_RESPONSES,
                "some-random-model",
                "https://gateway-a.example.com/v1/responses"), properties).capabilities();
        assertThat(differentApi.supportsModality(MediaModality.IMAGE)).isFalse();

        // Different provider, same origin+api: override must NOT apply.
        ModelCapabilities differentProvider = RuntimeRouteFactory.modelRef(live(
                "other-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "some-random-model",
                "https://gateway-a.example.com/v1/chat/completions"), properties).capabilities();
        assertThat(differentProvider.supportsModality(MediaModality.IMAGE)).isFalse();
    }

    /**
     * Fix #10: colliding model names that merely share a prefix with a verified model must
     * receive STRICTLY CONSERVATIVE defaults on official origins — no image, no PDF, no
     * nativeJsonSchema, no namedToolChoice.
     */
    @Test
    void collidingPrefixModelsOnOfficialOriginsStayConservative() {
        // gpt-4o-unverified must NOT inherit gpt-4o capabilities.
        ModelCapabilities gpt4oUnverified = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_RESPONSES,
                "gpt-4o-unverified",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(gpt4oUnverified.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(gpt4oUnverified.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(gpt4oUnverified.nativeJsonSchema()).isFalse();
        assertThat(gpt4oUnverified.nativeJsonSchemaWithTools()).isFalse();
        assertThat(gpt4oUnverified.namedToolChoice()).isFalse();

        // o123-unknown must NOT inherit o1/o3 capabilities.
        ModelCapabilities o123Unknown = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.OPENAI_RESPONSES,
                "o123-unknown",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(o123Unknown.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(o123Unknown.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(o123Unknown.nativeJsonSchema()).isFalse();
        assertThat(o123Unknown.namedToolChoice()).isFalse();

        // claude-9-future-unknown must NOT inherit any Claude capabilities.
        ModelCapabilities claudeFuture = RuntimeRouteFactory.modelRef(live(
                "anthropic",
                ModelApi.ANTHROPIC_MESSAGES,
                "claude-9-future-unknown",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(claudeFuture.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(claudeFuture.supportsModality(MediaModality.PDF)).isFalse();
        assertThat(claudeFuture.nativeJsonSchema()).isFalse();
        assertThat(claudeFuture.namedToolChoice()).isFalse();
    }

    /**
     * Fix #10: exact verified model IDs and their dated snapshots DO receive enhanced
     * capabilities on the official origin with a compatible protocol.
     */
    @Test
    void exactVerifiedModelsAndDatedSnapshotsReceiveEnhancedCapabilities() {
        // Exact verified OpenAI ID.
        ModelCapabilities gpt4o = RuntimeRouteFactory.modelRef(live(
                "openai", ModelApi.OPENAI_RESPONSES, "gpt-4o",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(gpt4o.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(gpt4o.nativeJsonSchema()).isTrue();
        assertThat(gpt4o.namedToolChoice()).isTrue();

        // Dated snapshot of a verified OpenAI ID.
        ModelCapabilities gpt4oDated = RuntimeRouteFactory.modelRef(live(
                "openai", ModelApi.OPENAI_RESPONSES, "gpt-4o-2024-08-06",
                "https://api.openai.com/v1/responses")).capabilities();
        assertThat(gpt4oDated.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(gpt4oDated.nativeJsonSchema()).isTrue();

        // Exact verified Anthropic ID.
        ModelCapabilities sonnet = RuntimeRouteFactory.modelRef(live(
                "anthropic", ModelApi.ANTHROPIC_MESSAGES, "claude-3-5-sonnet",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(sonnet.supportsModality(MediaModality.IMAGE)).isTrue();
        assertThat(sonnet.namedToolChoice()).isTrue();

        // -latest alias of a verified Anthropic ID.
        ModelCapabilities sonnetLatest = RuntimeRouteFactory.modelRef(live(
                "anthropic", ModelApi.ANTHROPIC_MESSAGES, "claude-3-5-sonnet-latest",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(sonnetLatest.supportsModality(MediaModality.IMAGE)).isTrue();

        // Dated snapshot of a verified Anthropic ID.
        ModelCapabilities sonnetDated = RuntimeRouteFactory.modelRef(live(
                "anthropic", ModelApi.ANTHROPIC_MESSAGES, "claude-3-5-sonnet-20241022",
                "https://api.anthropic.com/v1/messages")).capabilities();
        assertThat(sonnetDated.supportsModality(MediaModality.IMAGE)).isTrue();
    }

    /**
     * Fix #10: a verified model name on an INCOMPATIBLE protocol stays conservative — for
     * example an OpenAI model on the Anthropic protocol, or an Anthropic model on an
     * OpenAI protocol.
     */
    @Test
    void verifiedModelOnIncompatibleProtocolStaysConservative() {
        // OpenAI model on anthropic-messages protocol at the OpenAI origin: conservative.
        ModelCapabilities openAiOnAnthropicApi = RuntimeRouteFactory.modelRef(live(
                "openai",
                ModelApi.ANTHROPIC_MESSAGES,
                "gpt-4o",
                "https://api.openai.com/v1/messages")).capabilities();
        assertThat(openAiOnAnthropicApi.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(openAiOnAnthropicApi.nativeJsonSchema()).isFalse();
        assertThat(openAiOnAnthropicApi.namedToolChoice()).isFalse();

        // Anthropic model on openai-responses protocol at the Anthropic origin: conservative.
        ModelCapabilities anthropicOnOpenAiApi = RuntimeRouteFactory.modelRef(live(
                "anthropic",
                ModelApi.OPENAI_RESPONSES,
                "claude-3-5-sonnet",
                "https://api.anthropic.com/v1/responses")).capabilities();
        assertThat(anthropicOnOpenAiApi.supportsModality(MediaModality.IMAGE)).isFalse();
        assertThat(anthropicOnOpenAiApi.namedToolChoice()).isFalse();
    }

    /**
     * DeepSeek retains explicit streaming usage and reasoning-content compatibility without the
     * removed provider-specific preset.
     */
    @Test
    void deepSeekCompatibilityProfileIsExplicitAndConservativeOnReasoningEffort() {
        ModelRef deepseek = RuntimeRouteFactory.modelRef(live(
                "deepseek",
                ModelApi.OPENAI_COMPLETIONS,
                "deepseek-chat",
                "https://api.deepseek.com"));

        assertThat(deepseek.compatibility().supportsStreamUsage()).isTrue();
        assertThat(deepseek.compatibility().supportsReasoningEffort()).isFalse();
        assertThat(deepseek.compatibility().reasoningContentField()).isEqualTo("reasoning_content");
    }

    /**
     * P0-05: arbitrary gateways receive conservative compatibility instead of standard vendor
     * defaults, while the verified official DeepSeek origin keeps its explicit profile.
     */
    @Test
    void arbitraryGatewayUsesConservativeCompatibilityWhileOfficialDeepSeekKeepsExplicitProfile() {
        ModelRef custom = RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "gpt-4o",
                "https://gateway.example.com/v1"));
        assertThat(custom.compatibility().supportsStreamUsage()).isFalse();
        assertThat(custom.compatibility().useDeveloperRole()).isFalse();
        assertThat(custom.compatibility()).isEqualTo(
                io.github.kongweiguang.ja.ai.model.CompatibilityProfile.conservative());

        ModelRef deepseek = RuntimeRouteFactory.modelRef(live(
                "deepseek",
                ModelApi.OPENAI_COMPLETIONS,
                "deepseek-chat",
                "https://api.deepseek.com/v1"));
        assertThat(deepseek.compatibility().supportsStreamUsage()).isTrue();
        assertThat(deepseek.compatibility().reasoningContentField()).isEqualTo("reasoning_content");
    }

    /** P0-04: DeepSeek + Anthropic Messages blank endpoint resolves to DeepSeek Anthropic. */
    @Test
    void deepSeekAnthropicMessagesBlankEndpointUsesDeepSeekAnthropicBase() {
        ModelRef deepseek = RuntimeRouteFactory.modelRef(live(
                "deepseek",
                ModelApi.ANTHROPIC_MESSAGES,
                "deepseek-chat",
                ""));
        assertThat(deepseek.endpoint().toString())
                .isEqualTo("https://api.deepseek.com/anthropic/v1/messages");
    }

    /** P1-06: custom provider without a base URL fails fast instead of targeting OpenAI. */
    @Test
    void customProviderWithBlankEndpointFailsFast() {
        assertThatThrownBy(() -> RuntimeConfig.defaultEndpoint(
                "custom-provider", ModelApi.OPENAI_COMPLETIONS))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("Base URL is required for custom provider: custom-provider");
        assertThatThrownBy(() -> RuntimeRouteFactory.modelRef(live(
                "custom-provider", ModelApi.OPENAI_COMPLETIONS, "some-model", "")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Base URL is required for custom provider: custom-provider");
    }

    /** P0-03: protocol-valid Gemini query/template and gateway query are accepted by delegation. */
    @Test
    void protocolValidQueriesTemplatesAndUserinfoAreHandledByRouteSupport() {
        assertThat(RuntimeRouteFactory.modelRef(live(
                "google",
                ModelApi.GOOGLE_GEMINI,
                "gemini-2.5-flash",
                "https://generativelanguage.googleapis.com/v1beta/models/"
                        + "gemini-2.5-flash:streamGenerateContent?alt=sse"))
                .endpoint().toString())
                .isEqualTo("https://generativelanguage.googleapis.com/v1beta/models/"
                        + "gemini-2.5-flash:streamGenerateContent?alt=sse");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "google",
                ModelApi.GOOGLE_GEMINI,
                "gemini-2.5-flash",
                "https://generativelanguage.googleapis.com/v1beta/models/"
                        + "{model}:streamGenerateContent?alt=sse"))
                .endpoint().toString())
                .isEqualTo("https://generativelanguage.googleapis.com/v1beta/models/"
                        + "gemini-2.5-flash:streamGenerateContent?alt=sse");

        // Gemini {model} and {modelId} templates resolve once and keep official origin + multimodal caps.
        for (String placeholder : new String[] {"{model}", "{modelId}"}) {
            RuntimeConfig geminiTemplate = live(
                    "google",
                    ModelApi.GOOGLE_GEMINI,
                    "gemini-2.5-flash",
                    "https://generativelanguage.googleapis.com/v1beta/models/"
                            + placeholder + ":streamGenerateContent?alt=sse");
            ResolvedRoute resolved = RuntimeRouteFactory.resolveRoute(geminiTemplate);
            assertThat(resolved.normalizedOrigin())
                    .isEqualTo("https://generativelanguage.googleapis.com:443");
            ModelRef geminiRef = RuntimeRouteFactory.modelRef(resolved, null);
            assertThat(geminiRef.endpoint().toString())
                    .isEqualTo("https://generativelanguage.googleapis.com/v1beta/models/"
                            + "gemini-2.5-flash:streamGenerateContent?alt=sse");
            assertThat(geminiRef.capabilities().nativeJsonSchema()).isTrue();
            assertThat(geminiRef.capabilities().inputModalities())
                    .contains(MediaModality.TEXT, MediaModality.IMAGE, MediaModality.PDF,
                            MediaModality.TEXT_DOCUMENT);
        }
        assertThat(RuntimeRouteFactory.modelRef(live(
                "custom-provider",
                ModelApi.OPENAI_COMPLETIONS,
                "my-model",
                "https://gateway.example.com/v1?api-version=1"))
                .endpoint().toString())
                .isEqualTo("https://gateway.example.com/v1/chat/completions?api-version=1");

        assertThatThrownBy(() -> RuntimeRouteFactory.modelRef(live(
                "openai", ModelApi.OPENAI_COMPLETIONS, "gpt-4.1-mini",
                "https://user:s3cr3t@api.openai.com/v1")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageStartingWith("Invalid model endpoint")
                .hasMessageNotContaining("s3cr3t");
    }

    /** Anonymous credential configuration builds a keyless ModelRef via withoutCredential(). */
    @Test
    void anonymousCredentialBuildsKeylessModelRef() {
        RuntimeConfig keyless = new RuntimeConfig(
                RuntimeConfig.LIVE_MODE,
                "custom-local",
                ModelApi.OPENAI_COMPLETIONS,
                "local-model",
                "http://127.0.0.1:11434/v1",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                ModelRef.ANONYMOUS_CREDENTIAL_ID,
                RuntimeConfig.AUTH_ANONYMOUS,
                RuntimeConfig.DEFAULT_AUTO_COMPACT_ENABLED,
                RuntimeConfig.DEFAULT_CONTEXT_WINDOW_TOKENS,
                RuntimeConfig.DEFAULT_OUTPUT_RESERVE_TOKENS,
                RuntimeConfig.DEFAULT_AUTO_COMPACT_THRESHOLD,
                RuntimeConfig.DEFAULT_KEEP_RECENT_TOKENS,
                RuntimeConfig.DEFAULT_KEEP_RECENT_TURNS,
                RuntimeConfig.DEFAULT_SUMMARY_MODE,
                RuntimeConfig.DEFAULT_OBSERVATION_PRUNING_ENABLED,
                RuntimeConfig.DEFAULT_OVERFLOW_RECOVERY_ENABLED);
        ModelRef model = RuntimeRouteFactory.modelRef(keyless);
        assertThat(model.isAnonymous()).isTrue();
        assertThat(model.credentialId()).isEqualTo(ModelRef.ANONYMOUS_CREDENTIAL_ID);
    }

    /**
     * Endpoint expansion delegates to protocol-first routing so bare origins, versioned bases, and
     * complete endpoints are idempotent across all four real protocols.
     */
    @Test
    void endpointExpansionDelegatesToProtocolRouteSupport() {
        assertThat(RuntimeRouteFactory.modelRef(live(
                "deepseek", ModelApi.OPENAI_COMPLETIONS, "deepseek-chat", "https://api.deepseek.com"))
                .endpoint().toString())
                .isEqualTo("https://api.deepseek.com/v1/chat/completions");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "deepseek", ModelApi.ANTHROPIC_MESSAGES, "deepseek-chat",
                "https://api.deepseek.com/anthropic"))
                .endpoint().toString())
                .isEqualTo("https://api.deepseek.com/anthropic/v1/messages");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "magpie", ModelApi.OPENAI_COMPLETIONS, "auto/deepseek-v4.1-flash",
                "http://127.0.0.1:3425/v1/"))
                .endpoint().toString())
                .isEqualTo("http://127.0.0.1:3425/v1/chat/completions");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "openai", ModelApi.OPENAI_RESPONSES, "gpt-4.1-mini", "https://api.openai.com/v1"))
                .endpoint().toString())
                .isEqualTo("https://api.openai.com/v1/responses");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "anthropic", ModelApi.ANTHROPIC_MESSAGES, "claude-sonnet-4-5",
                "https://api.anthropic.com"))
                .endpoint().toString())
                .isEqualTo("https://api.anthropic.com/v1/messages");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "google", ModelApi.GOOGLE_GEMINI, "gemini-2.5-flash",
                "https://generativelanguage.googleapis.com/v1beta"))
                .endpoint().toString())
                .isEqualTo("https://generativelanguage.googleapis.com/v1beta/models/"
                        + "gemini-2.5-flash:streamGenerateContent?alt=sse");

        assertThat(RuntimeConfig.defaultEndpoint("deepseek", ModelApi.OPENAI_COMPLETIONS))
                .isEqualTo("https://api.deepseek.com/v1");
        assertThat(RuntimeRouteFactory.modelRef(live(
                "deepseek", ModelApi.OPENAI_COMPLETIONS, "deepseek-chat", ""))
                .endpoint().toString())
                .isEqualTo("https://api.deepseek.com/v1/chat/completions");
    }

    /** Delegated validation still rejects userinfo and conflicting protocol suffixes. */
    @Test
    void endpointValidationRejectsUserinfoAndConflictingSuffixes() {
        assertThatThrownBy(() -> RuntimeRouteFactory.modelRef(live(
                "openai", ModelApi.OPENAI_COMPLETIONS, "gpt-4.1-mini",
                "https://user:pass@api.openai.com/v1")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageStartingWith("Invalid model endpoint")
                .hasMessageNotContaining("user:");
        assertThatThrownBy(() -> RuntimeRouteFactory.modelRef(live(
                "openai", ModelApi.OPENAI_COMPLETIONS, "gpt-4.1-mini",
                "https://api.openai.com/v1/messages")))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageStartingWith("Invalid model endpoint");
    }

    /** Builds one live runtime config bound to the supplied route. */
    private static RuntimeConfig live(String provider, String api, String model, String endpoint) {
        String credentialId = RuntimeConfig.defaultCredentialId(provider);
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
                credentialId,
                RuntimeConfig.deriveAuthenticationMode(credentialId),
                RuntimeConfig.DEFAULT_AUTO_COMPACT_ENABLED,
                RuntimeConfig.DEFAULT_CONTEXT_WINDOW_TOKENS,
                RuntimeConfig.DEFAULT_OUTPUT_RESERVE_TOKENS,
                RuntimeConfig.DEFAULT_AUTO_COMPACT_THRESHOLD,
                RuntimeConfig.DEFAULT_KEEP_RECENT_TOKENS,
                RuntimeConfig.DEFAULT_KEEP_RECENT_TURNS,
                RuntimeConfig.DEFAULT_SUMMARY_MODE,
                RuntimeConfig.DEFAULT_OBSERVATION_PRUNING_ENABLED,
                RuntimeConfig.DEFAULT_OVERFLOW_RECOVERY_ENABLED);
    }
}
