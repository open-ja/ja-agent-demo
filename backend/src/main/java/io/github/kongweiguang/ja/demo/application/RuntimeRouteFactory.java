/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.ai.error.JaException;
import io.github.kongweiguang.ja.ai.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.model.CompatibilityProfile;
import io.github.kongweiguang.ja.ai.model.MediaModality;
import io.github.kongweiguang.ja.ai.model.ModelApi;
import io.github.kongweiguang.ja.ai.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.model.ModelRouteSupport;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.context.ContextBudget;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.starter.common.properties.JaCompactionProperties;
import io.github.kongweiguang.ja.starter.common.properties.JaProperties;
import java.net.URI;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Pure factory for public config merges and provider-neutral model routes.
 *
 * <p>Keeping URL expansion and partial-update rules out of the runtime coordinator makes the hot
 * swap boundary smaller and allows the connection probe to use exactly the same route mapping.
 * Capabilities are resolved from an explicit, verified route+model matrix: only known model
 * families on verified official origins advertise multimodal or native-schema support; unknown
 * models and arbitrary gateways stay strictly conservative unless a route-scoped override
 * explicitly enables a capability.
 *
 * @author kongweiguang
 */
final class RuntimeRouteFactory {
    /** Exact normalized origin of the official OpenAI API (including effective port). */
    private static final String OPENAI_ORIGIN = "https://api.openai.com:443";
    /** Exact normalized origin of the official Anthropic API (including effective port). */
    private static final String ANTHROPIC_ORIGIN = "https://api.anthropic.com:443";
    /** Exact normalized origin of the official DeepSeek API (including effective port). */
    private static final String DEEPSEEK_ORIGIN = "https://api.deepseek.com:443";
    /** Exact normalized origin of the official Google Gemini API (including effective port). */
    private static final String GEMINI_ORIGIN = "https://generativelanguage.googleapis.com:443";
    /** Non-PDF text document MIME types permitted under {@link MediaModality#TEXT_DOCUMENT}. */
    private static final Set<String> TEXT_DOCUMENT_MIME_TYPES = Set.of(
            "text/plain",
            "text/markdown",
            "text/csv",
            "application/json");

    /** Prevents instantiation of this static factory. */
    private RuntimeRouteFactory() {
    }

    /** Creates the context budget from the externalized compaction policy. */
    static ContextBudget contextBudget(JaProperties properties) {
        JaCompactionProperties compaction = properties.getCompaction();
        return new ContextBudget(
                compaction.getContextWindowTokens(),
                compaction.getOutputReserveTokens(),
                compaction.getAutoCompactThreshold(),
                compaction.getKeepRecentTurns());
    }

    /**
     * Resolves a {@link RuntimeConfig} once into an immutable {@link ResolvedRoute} carrying the
     * expanded endpoint URI and canonical {@code scheme://host:port} origin.
     *
     * <p>Resolving once guarantees credential scoping, {@code ModelRef} construction, and
     * capability lookup agree even when the user supplies Gemini {@code {model}} /
     * {@code {modelId}} template URLs.
     */
    static ResolvedRoute resolveRoute(RuntimeConfig config) {
        java.util.Objects.requireNonNull(config, "config");
        if (config.isDemo()) {
            return new ResolvedRoute(config, URI.create("http://localhost/demo-sim"), null);
        }
        String configured = config.endpoint();
        if (configured == null || configured.isBlank()) {
            configured = RuntimeConfig.defaultEndpoint(config.provider(), config.api());
        }
        String trimmed = configured.trim();
        URI resolved = endpoint(config, trimmed);
        String origin = ModelRouteSupport.normalizedOrigin(resolved);
        if (origin == null || origin.isBlank()) {
            throw new IllegalArgumentException(
                    "Invalid model endpoint " + ModelRouteSupport.redactEndpoint(trimmed)
                            + ": missing origin");
        }
        return new ResolvedRoute(config, resolved, origin);
    }

    /** Converts public settings to a provider-neutral model route with truthful vendor defaults. */
    static ModelRef modelRef(RuntimeConfig config) {
        return modelRef(resolveRoute(config), null);
    }

    /**
     * Converts public settings to a provider-neutral model route with truthful capability resolution.
     */
    static ModelRef modelRef(RuntimeConfig config, DemoProperties demoProperties) {
        return modelRef(resolveRoute(config), demoProperties);
    }

    /**
     * Converts a pre-resolved route to a provider-neutral {@link ModelRef} without re-parsing URLs.
     *
     * <p>Capabilities are resolved from an explicit route+model matrix keyed by exact normalized
     * origin and verified model family. Demo mode declares full simulated capabilities; verified
     * OpenAI/Anthropic/Gemini official origins with known multimodal model families advertise
     * image/PDF; DeepSeek, Magpie, unknown models, and arbitrary gateways stay conservative so
     * backend validation, structured-output strategy, and the capabilities endpoint all share one
     * truthful source. Explicit route-scoped overrides in {@link DemoProperties} take precedence.
     */
    static ModelRef modelRef(ResolvedRoute route, DemoProperties demoProperties) {
        RuntimeConfig config = route.config();
        if (config.isDemo()) {
            return new ModelRef(
                    "demo", config.model(), DemoSimulatedProvider.API,
                    route.endpoint(), null,
                    CompatibilityProfile.standard(),
                    demoCapabilities(demoProperties));
        }
        String api = config.api();
        String provider = config.provider();
        URI endpoint = route.endpoint();
        String origin = route.normalizedOrigin();
        CompatibilityProfile compatibility;
        if (ModelApi.OPENAI_COMPLETIONS.equals(api) && DEEPSEEK_ORIGIN.equals(origin)) {
            compatibility = CompatibilityProfile.builder()
                    .supportsStreamUsage(true)
                    .supportsReasoningEffort(false)
                    .reasoningContentField("reasoning_content")
                    .build();
        } else {
            compatibility = ModelRouteSupport.defaultCompatibility(api, endpoint);
        }
        ModelCapabilities capabilities = resolveCapabilities(route, demoProperties);
        ModelRef modelRef = new ModelRef(
                provider,
                config.model(),
                api,
                endpoint,
                config.credentialId(),
                compatibility,
                capabilities);
        return config.isAnonymous()
                ? modelRef.withoutCredential()
                : modelRef;
    }

    /**
     * Resolves truthful route-specific capabilities from the explicit route+model matrix.
     *
     * <p>The resolution order is: (1) exact route-scoped property override, (2) demo full
     * capabilities, (3) verified official origin + verified model family, (4) strictly conservative
     * defaults for everything else (unknown models, arbitrary gateways, DeepSeek, Magpie).
     */
    private static ModelCapabilities resolveCapabilities(
            ResolvedRoute route, DemoProperties demoProperties) {
        RuntimeConfig config = route.config();
        String origin = route.normalizedOrigin();
        DemoProperties.CapabilityOverride override = demoProperties == null
                ? null
                : demoProperties.findCapabilityOverride(
                        config.provider(), config.api(), origin, config.model());
        if (override != null) {
            return override.toCapabilities();
        }
        String model = config.model() == null ? "" : config.model().toLowerCase(Locale.ROOT);

        if (OPENAI_ORIGIN.equals(origin)) {
            return openAiOfficialCapabilities(model, config.api());
        }
        if (ANTHROPIC_ORIGIN.equals(origin)) {
            return anthropicOfficialCapabilities(model, config.api());
        }
        if (GEMINI_ORIGIN.equals(origin) && ModelApi.GOOGLE_GEMINI.equals(config.api())) {
            Set<MediaModality> modalities = Set.of(
                    MediaModality.TEXT, MediaModality.IMAGE, MediaModality.PDF, MediaModality.TEXT_DOCUMENT);
            return capabilities(true, true, true, true, modalities, mimeTypesFor(modalities));
        }
        if (DEEPSEEK_ORIGIN.equals(origin) || isConfiguredMagpieOrigin(origin)) {
            return conservativeTextCapabilities();
        }
        // Arbitrary/custom gateway: strictly conservative regardless of model name.
        return conservativeTextCapabilities();
    }

    /**
     * Returns capabilities for the verified official OpenAI origin.
     *
     * <p>Only explicitly verified model IDs (or their narrowly-defined dated snapshots) on a
     * compatible OpenAI protocol ({@code openai-responses} or {@code openai-completions})
     * advertise image + PDF + tools + namedToolChoice + nativeJsonSchema. Unknown or
     * colliding model names (for example {@code gpt-4o-unverified} or {@code o123-unknown})
     * stay strictly conservative.
     */
    private static ModelCapabilities openAiOfficialCapabilities(String model, String api) {
        boolean protocolSupportsNativeSchema = ModelApi.OPENAI_RESPONSES.equals(api)
                || ModelApi.OPENAI_COMPLETIONS.equals(api);
        if (protocolSupportsNativeSchema && isVerifiedOpenAiModel(model)) {
            Set<MediaModality> modalities = new LinkedHashSet<>();
            modalities.add(MediaModality.TEXT);
            modalities.add(MediaModality.IMAGE);
            modalities.add(MediaModality.PDF);
            modalities.add(MediaModality.TEXT_DOCUMENT);
            return capabilities(
                    true, true, true, true, modalities,
                    mimeTypesFor(modalities));
        }
        return conservativeTextCapabilities();
    }

    /**
     * Returns capabilities for the verified official Anthropic origin.
     *
     * <p>Only explicitly verified Claude model IDs (or their {@code -latest} / dated
     * snapshots) on the {@code anthropic-messages} protocol advertise image + PDF + tools +
     * namedToolChoice. Native JSON schema stays false. Unknown models stay conservative.
     */
    private static ModelCapabilities anthropicOfficialCapabilities(String model, String api) {
        if (ModelApi.ANTHROPIC_MESSAGES.equals(api) && isVerifiedAnthropicModel(model)) {
            Set<MediaModality> modalities = new LinkedHashSet<>();
            modalities.add(MediaModality.TEXT);
            modalities.add(MediaModality.IMAGE);
            modalities.add(MediaModality.PDF);
            modalities.add(MediaModality.TEXT_DOCUMENT);
            return capabilities(
                    true, false, false, true, modalities,
                    mimeTypesFor(modalities));
        }
        return conservativeTextCapabilities();
    }

    /**
     * Returns strictly conservative capabilities: text + textDocument + tools only.
     *
     * <p>No image, no PDF, no nativeJsonSchema, no namedToolChoice. Used for DeepSeek, Magpie,
     * unknown models on official origins, and all arbitrary/custom gateways so {@code AUTO}
     * cleanly uses {@code ToolFallbackStrategy}.
     */
    private static ModelCapabilities conservativeTextCapabilities() {
        Set<MediaModality> modalities = Set.of(MediaModality.TEXT, MediaModality.TEXT_DOCUMENT);
        return capabilities(
                true, false, false, false, modalities, mimeTypesFor(modalities));
    }

    /** Exact verified OpenAI model IDs eligible for enhanced capabilities on the official origin. */
    private static final Set<String> VERIFIED_OPENAI_MODELS = Set.of(
            "gpt-4o", "gpt-4o-mini",
            "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano",
            "o1", "o1-mini",
            "o3", "o3-mini",
            "o4-mini");

    /** Dated snapshot suffix for OpenAI models, for example {@code -2024-08-06}. */
    private static final Pattern OPENAI_DATED_SNAPSHOT =
            Pattern.compile("^(.+)-20\\d{2}-\\d{2}-\\d{2}$");

    /** Exact verified Anthropic Claude model IDs eligible for enhanced capabilities. */
    private static final Set<String> VERIFIED_ANTHROPIC_MODELS = Set.of(
            "claude-sonnet-4-5", "claude-sonnet-4-0",
            "claude-opus-4-0", "claude-opus-4-1",
            "claude-3-7-sonnet",
            "claude-3-5-sonnet", "claude-3-5-haiku",
            "claude-3-opus");

    /** Dated snapshot suffix for Anthropic models, for example {@code -20241022}. */
    private static final Pattern ANTHROPIC_DATED_SNAPSHOT =
            Pattern.compile("^(.+)-20\\d{6}$");

    /**
     * Returns whether the model name is an exact verified OpenAI model ID or a dated snapshot
     * of one. Unrestricted prefix matching is deliberately NOT used: {@code gpt-4o-unverified}
     * and {@code o123-unknown} must NOT match.
     */
    private static boolean isVerifiedOpenAiModel(String model) {
        if (VERIFIED_OPENAI_MODELS.contains(model)) {
            return true;
        }
        java.util.regex.Matcher matcher = OPENAI_DATED_SNAPSHOT.matcher(model);
        return matcher.matches() && VERIFIED_OPENAI_MODELS.contains(matcher.group(1));
    }

    /**
     * Returns whether the model name is an exact verified Anthropic model ID, a {@code -latest}
     * alias of one, or a dated snapshot of one. Unrestricted prefix matching is deliberately
     * NOT used: {@code claude-9-future-unknown} must NOT match.
     */
    private static boolean isVerifiedAnthropicModel(String model) {
        if (VERIFIED_ANTHROPIC_MODELS.contains(model)) {
            return true;
        }
        if (model.endsWith("-latest")
                && VERIFIED_ANTHROPIC_MODELS.contains(
                        model.substring(0, model.length() - "-latest".length()))) {
            return true;
        }
        java.util.regex.Matcher matcher = ANTHROPIC_DATED_SNAPSHOT.matcher(model);
        return matcher.matches() && VERIFIED_ANTHROPIC_MODELS.contains(matcher.group(1));
    }

    /** Returns whether the origin matches the configured local Magpie origin exactly. */
    private static boolean isConfiguredMagpieOrigin(String origin) {
        if (origin == null) {
            return false;
        }
        // STRICT exact match only — no implicit localhost <-> 127.0.0.1 hostname alias.
        return origin.equals("http://127.0.0.1:3425");
    }

    /** Returns demo-mode capabilities: full tools, streaming, structured output, and all modalities. */
    private static ModelCapabilities demoCapabilities(DemoProperties demoProperties) {
        DemoProperties.CapabilityOverride override = demoProperties == null
                ? null
                : demoProperties.findCapabilityOverride(
                        "demo", DemoSimulatedProvider.API, null, RuntimeConfig.DEMO_MODEL);
        if (override != null) {
            return override.toCapabilities();
        }
        return capabilities(
                true, true, true, true,
                Set.of(MediaModality.TEXT, MediaModality.IMAGE, MediaModality.PDF, MediaModality.TEXT_DOCUMENT),
                AttachmentLimits.defaults().allowedMimeTypes());
    }

    /**
     * Builds the MIME allow-list strictly matching the declared modality set.
     *
     * <p>{@code TEXT_DOCUMENT} intentionally excludes {@code application/pdf} because PDF has its
     * own modality gate. An empty non-text modality set stays empty rather than widening to all
     * defaults so text-only routes truthfully advertise no attachment support.
     */
    static Set<String> mimeTypesFor(Set<MediaModality> modalities) {
        Set<String> mimeTypes = new LinkedHashSet<>();
        for (MediaModality modality : modalities) {
            switch (modality) {
                case IMAGE -> mimeTypes.addAll(AttachmentLimits.DEFAULT_IMAGE_MIME_TYPES);
                case PDF -> mimeTypes.add("application/pdf");
                case TEXT_DOCUMENT -> mimeTypes.addAll(TEXT_DOCUMENT_MIME_TYPES);
                case TEXT -> { /* text is always implicitly supported */ }
            }
        }
        return Set.copyOf(mimeTypes);
    }

    /** Builds one immutable capability descriptor with the shared attachment budget. */
    private static ModelCapabilities capabilities(
            boolean tools,
            boolean nativeJsonSchema,
            boolean nativeJsonSchemaWithTools,
            boolean namedToolChoice,
            Set<MediaModality> modalities,
            Set<String> mimeTypes) {
        return new ModelCapabilities(
                tools,
                nativeJsonSchema,
                nativeJsonSchemaWithTools,
                namedToolChoice,
                modalities,
                mimeTypes,
                AttachmentLimits.defaults());
    }

    /** Merges a partial web command with the current immutable configuration. */
    static RuntimeConfig mergedConfig(RuntimeConfig current, RuntimeConfigUpdate update) {
        if (update.apiKey() != null && update.apiKey().isBlank()) {
            throw new IllegalArgumentException("apiKey must not be blank when supplied");
        }
        if (update.apiKey() != null && update.apiKey().length() > 4_096) {
            throw new IllegalArgumentException("apiKey is too long");
        }
        if (update.apiKey() != null && Boolean.TRUE.equals(update.clearApiKey())) {
            throw new IllegalArgumentException("apiKey and clearApiKey cannot be used together");
        }
        String requestedMode = update.mode() == null ? null : update.mode().trim();
        if (requestedMode != null
                && !RuntimeConfig.DEMO_MODE.equalsIgnoreCase(requestedMode)
                && !RuntimeConfig.LIVE_MODE.equalsIgnoreCase(requestedMode)
                && !"real".equalsIgnoreCase(requestedMode)) {
            throw new IllegalArgumentException("Unsupported mode: " + requestedMode);
        }
        ThinkingLevel thinking = update.thinkingLevel() == null ? current.thinkingLevel() : update.thinkingLevel();
        String prompt = update.systemPrompt() == null ? current.systemPrompt() : update.systemPrompt();
        ToolExecutionMode executionMode = update.toolExecutionMode() == null
                ? current.toolExecutionMode()
                : update.toolExecutionMode();
        int maxTurns = update.maxTurns() == null ? current.maxTurns() : update.maxTurns();
        boolean autoCompactEnabled = update.autoCompactEnabled() == null
                ? current.autoCompactEnabled()
                : update.autoCompactEnabled();
        int contextWindowTokens = update.contextWindowTokens() == null
                ? current.contextWindowTokens()
                : update.contextWindowTokens();
        int outputReserveTokens = update.outputReserveTokens() == null
                ? current.outputReserveTokens()
                : update.outputReserveTokens();
        double autoCompactThreshold = update.autoCompactThreshold() == null
                ? current.autoCompactThreshold()
                : update.autoCompactThreshold();
        int keepRecentTokens = update.keepRecentTokens() == null
                ? current.keepRecentTokens()
                : update.keepRecentTokens();
        int keepRecentTurns = update.keepRecentTurns() == null
                ? current.keepRecentTurns()
                : update.keepRecentTurns();
        String summaryMode = update.summaryMode() == null
                ? current.summaryMode()
                : RuntimeConfig.normalizeSummaryMode(update.summaryMode());
        boolean observationPruningEnabled = update.observationPruningEnabled() == null
                ? current.observationPruningEnabled()
                : update.observationPruningEnabled();
        boolean overflowRecoveryEnabled = update.overflowRecoveryEnabled() == null
                ? current.overflowRecoveryEnabled()
                : update.overflowRecoveryEnabled();

        String requestedAuthMode = update.authenticationMode() == null
                || update.authenticationMode().isBlank()
                ? null
                : RuntimeConfig.normalizeAuthenticationMode(update.authenticationMode());

        // Disabled live-form values must not leak into a deliberately selected demo route.
        if (requestedMode != null && RuntimeConfig.DEMO_MODE.equalsIgnoreCase(requestedMode)) {
            if (update.apiKey() != null) {
                throw new IllegalArgumentException("apiKey cannot be supplied in demo mode");
            }
            return new RuntimeConfig(
                    RuntimeConfig.DEMO_MODE, "demo", DemoSimulatedProvider.API, RuntimeConfig.DEMO_MODEL,
                    "", thinking, prompt, executionMode, maxTurns, "DEMO_API_KEY",
                    RuntimeConfig.AUTH_API_KEY,
                    autoCompactEnabled, contextWindowTokens, outputReserveTokens, autoCompactThreshold,
                    keepRecentTokens, keepRecentTurns, summaryMode,
                    observationPruningEnabled, overflowRecoveryEnabled);
        }

        boolean demoRequested;
        if (requestedMode != null) {
            demoRequested = false;
        } else if (update.api() != null && !update.api().isBlank()) {
            demoRequested = DemoSimulatedProvider.API.equalsIgnoreCase(update.api().trim());
        } else {
            demoRequested = current.isDemo();
        }
        if (requestedMode != null && update.api() != null
                && DemoSimulatedProvider.API.equalsIgnoreCase(update.api().trim())) {
            throw new IllegalArgumentException("live mode requires a real provider api");
        }
        String api = update.api() == null || update.api().isBlank()
                ? demoRequested ? DemoSimulatedProvider.API
                        : RuntimeConfig.DEMO_API.equals(current.api()) ? ModelApi.OPENAI_COMPLETIONS : current.api()
                : update.api().trim().toLowerCase(Locale.ROOT);
        if (DemoSimulatedProvider.API.equals(api)) {
            demoRequested = true;
        }
        if (!DemoSimulatedProvider.API.equals(api)
                && !ModelApi.OPENAI_COMPLETIONS.equals(api)
                && !ModelApi.OPENAI_RESPONSES.equals(api)
                && !ModelApi.ANTHROPIC_MESSAGES.equals(api)
                && !ModelApi.GOOGLE_GEMINI.equals(api)) {
            throw new IllegalArgumentException("Unsupported api: " + api);
        }
        if (demoRequested && update.apiKey() != null) {
            throw new IllegalArgumentException("apiKey cannot be supplied in demo mode");
        }
        boolean routeChanged = !api.equals(current.api());
        String provider = update.provider() == null || update.provider().isBlank()
                ? routeChanged ? RuntimeConfig.defaultProvider(api) : current.provider()
                : update.provider().trim().toLowerCase(Locale.ROOT);
        if (demoRequested) {
            provider = "demo";
        }
        boolean providerChanged = !provider.equals(current.provider());
        String authenticationMode;
        if (demoRequested) {
            authenticationMode = RuntimeConfig.AUTH_API_KEY;
        } else if (requestedAuthMode != null) {
            authenticationMode = requestedAuthMode;
        } else if (routeChanged || providerChanged || current.isDemo()) {
            authenticationMode = RuntimeConfig.AUTH_API_KEY;
        } else {
            authenticationMode = current.authenticationMode();
        }
        if (!demoRequested
                && RuntimeConfig.AUTH_ANONYMOUS.equals(authenticationMode)
                && update.apiKey() != null) {
            throw new IllegalArgumentException(
                    "apiKey cannot be supplied when authenticationMode is ANONYMOUS");
        }
        String model = demoRequested ? RuntimeConfig.DEMO_MODEL
                : update.model() == null || update.model().isBlank()
                        ? routeChanged || providerChanged
                                ? RuntimeConfig.defaultModel(provider, api)
                                : current.model()
                        : update.model().trim();
        String credentialId;
        if (demoRequested) {
            credentialId = "DEMO_API_KEY";
        } else if (RuntimeConfig.AUTH_ANONYMOUS.equals(authenticationMode)) {
            credentialId = ModelRef.ANONYMOUS_CREDENTIAL_ID;
        } else if (routeChanged
                || providerChanged
                || current.isAnonymous()
                || ModelRef.ANONYMOUS_CREDENTIAL_ID.equals(current.credentialId())) {
            credentialId = RuntimeConfig.defaultCredentialId(provider);
        } else {
            credentialId = current.credentialId();
        }
        String endpoint = demoRequested ? "" : update.endpoint() == null
                ? routeChanged || providerChanged
                        ? RuntimeConfig.defaultEndpoint(provider, api)
                        : current.endpoint()
                : update.endpoint().trim();
        if (!demoRequested && endpoint.isBlank()) {
            endpoint = RuntimeConfig.defaultEndpoint(provider, api);
        }
        return new RuntimeConfig(
                demoRequested ? RuntimeConfig.DEMO_MODE : RuntimeConfig.LIVE_MODE,
                provider, api, model, endpoint, thinking, prompt, executionMode, maxTurns, credentialId,
                authenticationMode,
                autoCompactEnabled, contextWindowTokens, outputReserveTokens, autoCompactThreshold,
                keepRecentTokens, keepRecentTurns, summaryMode,
                observationPruningEnabled, overflowRecoveryEnabled);
    }

    /** Resolves a complete endpoint, delegating validation and expansion to Ja's route support. */
    private static URI endpoint(RuntimeConfig config, String trimmed) {
        try {
            return ModelRouteSupport.resolveEndpoint(config.api(), config.model(), trimmed);
        } catch (IllegalArgumentException | JaException error) {
            String detail = error.getMessage() == null || error.getMessage().isBlank()
                    ? ""
                    : ": " + error.getMessage();
            throw new IllegalArgumentException(
                    "Invalid model endpoint " + ModelRouteSupport.redactEndpoint(trimmed) + detail,
                    error);
        }
    }
}
