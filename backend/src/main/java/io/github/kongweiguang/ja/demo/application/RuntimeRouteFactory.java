/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.ai.domain.model.AttachmentLimits;
import io.github.kongweiguang.ja.ai.domain.model.CompatibilityProfile;
import io.github.kongweiguang.ja.ai.domain.model.MediaModality;
import io.github.kongweiguang.ja.ai.domain.model.ModelApi;
import io.github.kongweiguang.ja.ai.domain.model.ModelCapabilities;
import io.github.kongweiguang.ja.ai.domain.model.ModelRef;
import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.domain.context.ContextBudget;
import io.github.kongweiguang.ja.agent.domain.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.demo.infrastructure.DemoSimulatedProvider;
import io.github.kongweiguang.ja.spring.properties.JaAgentProperties;
import java.net.URI;
import java.util.Locale;
import java.util.Set;

/**
 * Pure factory for public config merges and provider-neutral model routes.
 *
 * <p>Keeping URL expansion and partial-update rules out of the runtime coordinator makes the hot
 * swap boundary smaller and allows the connection probe to use exactly the same route mapping.
 *
 * @author kongweiguang
 */
final class RuntimeRouteFactory {
    /** Prevents instantiation of this static factory. */
    private RuntimeRouteFactory() {
    }

    /** Creates the context budget from the externalized compaction policy. */
    static ContextBudget contextBudget(JaAgentProperties properties) {
        JaAgentProperties.CompactionProperties compaction = properties.getCompaction();
        return new ContextBudget(
                compaction.getContextWindowTokens(),
                compaction.getOutputReserveTokens(),
                compaction.getAutoCompactThreshold(),
                compaction.getKeepRecentTurns());
    }

    /** Converts public settings to a provider-neutral model route with safe vendor defaults. */
    static ModelRef modelRef(RuntimeConfig config) {
        if (config.isDemo()) {
            return new ModelRef(
                    "demo", config.model(), DemoSimulatedProvider.API,
                    URI.create("http://localhost/demo-sim"), null,
                    CompatibilityProfile.standard(),
                    fullCapabilities(true, true, true));
        }
        String api = config.api();
        String provider = config.provider();
        URI endpoint = endpoint(config);
        CompatibilityProfile compatibility = switch (api) {
            case ModelApi.OPENAI_COMPLETIONS -> "deepseek".equals(provider)
                    ? CompatibilityProfile.deepSeek()
                    : CompatibilityProfile.standard();
            case ModelApi.OPENAI_RESPONSES, ModelApi.ANTHROPIC_MESSAGES -> CompatibilityProfile.standard();
            default -> CompatibilityProfile.openAiCompatible();
        };
        boolean officialOpenAi = isOfficialOpenAiEndpoint(endpoint);
        boolean nativeSchema = officialOpenAi && api.startsWith("openai-");
        return new ModelRef(
                provider,
                config.model(),
                api,
                endpoint,
                config.credentialId(),
                compatibility,
                fullCapabilities(true, nativeSchema, nativeSchema));
    }

    /**
     * Builds explicit multimodal capabilities shared by demo and configured live routes.
     *
     * <p>OpenAI-compatible gateways (for example a local Magpie DeepSeek endpoint) keep native
     * tools and forced named tool choice but leave native JSON Schema disabled so AUTO structured
     * output cleanly selects {@code ToolFallbackStrategy}; only the official OpenAI endpoint enables
     * native schema fields. All configured routes accept the default image and document MIME sets.
     */
    private static ModelCapabilities fullCapabilities(
            boolean tools, boolean nativeJsonSchema, boolean nativeJsonSchemaWithTools) {
        AttachmentLimits limits = AttachmentLimits.defaults();
        return new ModelCapabilities(
                tools,
                nativeJsonSchema,
                nativeJsonSchemaWithTools,
                true,
                Set.of(
                        MediaModality.TEXT,
                        MediaModality.IMAGE,
                        MediaModality.PDF,
                        MediaModality.TEXT_DOCUMENT),
                limits.allowedMimeTypes(),
                limits);
    }

    /** Returns whether the complete endpoint targets the official OpenAI API host. */
    private static boolean isOfficialOpenAiEndpoint(URI endpoint) {
        String host = endpoint.getHost();
        return host != null && "api.openai.com".equalsIgnoreCase(host);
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

        // Disabled live-form values must not leak into a deliberately selected demo route.
        if (requestedMode != null && RuntimeConfig.DEMO_MODE.equalsIgnoreCase(requestedMode)) {
            return new RuntimeConfig(
                    RuntimeConfig.DEMO_MODE, "demo", DemoSimulatedProvider.API, RuntimeConfig.DEMO_MODEL,
                    "", thinking, prompt, executionMode, maxTurns, "DEMO_API_KEY");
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
                && !ModelApi.ANTHROPIC_MESSAGES.equals(api)) {
            throw new IllegalArgumentException("Unsupported api: " + api);
        }
        boolean routeChanged = !api.equals(current.api());
        String provider = update.provider() == null || update.provider().isBlank()
                ? routeChanged ? RuntimeConfig.defaultProvider(api) : current.provider()
                : update.provider().trim().toLowerCase(Locale.ROOT);
        if (demoRequested) {
            provider = "demo";
        }
        boolean providerChanged = !provider.equals(current.provider());
        String model = demoRequested ? RuntimeConfig.DEMO_MODEL
                : update.model() == null || update.model().isBlank()
                        ? routeChanged || providerChanged
                                ? RuntimeConfig.defaultModel(provider, api)
                                : current.model()
                        : update.model().trim();
        String credentialId = demoRequested ? "DEMO_API_KEY"
                : routeChanged || providerChanged
                        ? RuntimeConfig.defaultCredentialId(provider)
                        : current.credentialId();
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
                provider, api, model, endpoint, thinking, prompt, executionMode, maxTurns, credentialId);
    }

    /** Resolves a complete endpoint, accepting either a full URL or a conventional provider base URL. */
    private static URI endpoint(RuntimeConfig config) {
        String configured = config.endpoint();
        if (configured == null || configured.isBlank()) {
            return URI.create(RuntimeConfig.defaultEndpoint(config.provider(), config.api()));
        }
        try {
            String normalizedConfigured = configured.trim().replaceAll("/+$", "");
            URI uri = URI.create(normalizedConfigured);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (!("http".equals(scheme) || "https".equals(scheme))
                    || uri.getHost() == null
                    || uri.getUserInfo() != null
                    || uri.getRawQuery() != null
                    || uri.getRawFragment() != null) {
                throw new IllegalArgumentException(
                        "endpoint must be an HTTP(S) URL without credentials, query, or fragment");
            }
            String path = uri.getPath() == null ? "" : uri.getPath();
            if (path.endsWith("/chat/completions")
                    || path.endsWith("/responses")
                    || path.endsWith("/messages")) {
                return uri;
            }
            String suffix = switch (config.api()) {
                case ModelApi.OPENAI_COMPLETIONS -> path.isEmpty() && !"deepseek".equalsIgnoreCase(config.provider())
                        ? "/v1/chat/completions"
                        : "/chat/completions";
                case ModelApi.OPENAI_RESPONSES -> path.isEmpty() ? "/v1/responses" : "/responses";
                case ModelApi.ANTHROPIC_MESSAGES -> path.isEmpty() ? "/v1/messages" : "/messages";
                default -> "";
            };
            return URI.create(normalizedConfigured + suffix);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Invalid model endpoint", error);
        }
    }
}
