/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import io.github.kongweiguang.ja.ai.model.ModelApi;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.agent.spring.properties.JaAgentProperties;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

/**
 * Immutable public runtime settings; credential material is deliberately held by another port.
 *
 * <p>The endpoint is the user-facing base or complete URL, not an internal transport detail.
 * Protocol path expansion happens only when a {@code ModelRef} is built.
 *
 * @author kongweiguang
 */
public record RuntimeConfig(
        String mode,
        String provider,
        String api,
        String model,
        String endpoint,
        ThinkingLevel thinkingLevel,
        String systemPrompt,
        ToolExecutionMode toolExecutionMode,
        int maxTurns,
        String credentialId,
        boolean autoCompactEnabled,
        int contextWindowTokens,
        int outputReserveTokens,
        double autoCompactThreshold,
        int keepRecentTokens,
        int keepRecentTurns,
        String summaryMode,
        boolean observationPruningEnabled,
        boolean overflowRecoveryEnabled) {
    public static final String DEMO_MODE = "demo";
    public static final String LIVE_MODE = "live";
    public static final String DEMO_API = "demo-sim";
    public static final String DEMO_MODEL = "ja-demo-sim";
    public static final String DEFAULT_PROMPT = "You are Ja, a reliable Java 21 backend agent assistant.";
    public static final String DEFAULT_MAGPIE_MODEL = "auto/deepseek-v4.1-flash";
    public static final String DEFAULT_MAGPIE_ENDPOINT = "http://127.0.0.1:3425/v1";
    public static final boolean DEFAULT_AUTO_COMPACT_ENABLED = true;
    public static final int DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
    public static final int DEFAULT_OUTPUT_RESERVE_TOKENS = 8_192;
    public static final double DEFAULT_AUTO_COMPACT_THRESHOLD = 0.80;
    public static final int DEFAULT_KEEP_RECENT_TOKENS = 16_384;
    public static final int DEFAULT_KEEP_RECENT_TURNS = 2;
    public static final String DEFAULT_SUMMARY_MODE = "auto";
    public static final boolean DEFAULT_OBSERVATION_PRUNING_ENABLED = true;
    public static final boolean DEFAULT_OVERFLOW_RECOVERY_ENABLED = true;
    private static final Set<String> SUPPORTED_APIS = Set.of(
            DEMO_API,
            ModelApi.OPENAI_COMPLETIONS,
            ModelApi.OPENAI_RESPONSES,
            ModelApi.ANTHROPIC_MESSAGES,
            ModelApi.GOOGLE_GEMINI);
    private static final Set<String> SUPPORTED_SUMMARY_MODES = Set.of(
            "auto", "model", "deterministic");

    /** Backward-compatible constructor applying default context-compaction settings. */
    public RuntimeConfig(
            String mode,
            String provider,
            String api,
            String model,
            String endpoint,
            ThinkingLevel thinkingLevel,
            String systemPrompt,
            ToolExecutionMode toolExecutionMode,
            int maxTurns,
            String credentialId) {
        this(
                mode,
                provider,
                api,
                model,
                endpoint,
                thinkingLevel,
                systemPrompt,
                toolExecutionMode,
                maxTurns,
                credentialId,
                DEFAULT_AUTO_COMPACT_ENABLED,
                DEFAULT_CONTEXT_WINDOW_TOKENS,
                DEFAULT_OUTPUT_RESERVE_TOKENS,
                DEFAULT_AUTO_COMPACT_THRESHOLD,
                DEFAULT_KEEP_RECENT_TOKENS,
                DEFAULT_KEEP_RECENT_TURNS,
                DEFAULT_SUMMARY_MODE,
                DEFAULT_OBSERVATION_PRUNING_ENABLED,
                DEFAULT_OVERFLOW_RECOVERY_ENABLED);
    }

    /** Normalizes and validates every non-secret value at the application boundary. */
    public RuntimeConfig {
        api = requireText(api, "api", 64).toLowerCase(Locale.ROOT);
        if (!SUPPORTED_APIS.contains(api)) {
            throw new IllegalArgumentException("Unsupported api: " + api);
        }
        mode = normalizeMode(mode, api);
        provider = requireText(provider, "provider", 64).toLowerCase(Locale.ROOT);
        model = requireText(model, "model", 512);
        endpoint = endpoint == null ? "" : endpoint.trim();
        if (endpoint.length() > 2_048) {
            throw new IllegalArgumentException("endpoint is too long");
        }
        thinkingLevel = Objects.requireNonNull(thinkingLevel, "thinkingLevel");
        systemPrompt = systemPrompt == null ? DEFAULT_PROMPT : systemPrompt;
        toolExecutionMode = Objects.requireNonNull(toolExecutionMode, "toolExecutionMode");
        credentialId = requireText(credentialId, "credentialId", 128);
        if (maxTurns <= 0 || maxTurns > 100) {
            throw new IllegalArgumentException("maxTurns must be between 1 and 100");
        }
        if (systemPrompt.length() > 20_000) {
            throw new IllegalArgumentException("systemPrompt is too long");
        }
        if (outputReserveTokens < 0) {
            throw new IllegalArgumentException("outputReserveTokens must be >= 0");
        }
        if (contextWindowTokens <= outputReserveTokens) {
            throw new IllegalArgumentException(
                    "contextWindowTokens must be greater than outputReserveTokens");
        }
        if (!Double.isFinite(autoCompactThreshold)
                || autoCompactThreshold <= 0.0
                || autoCompactThreshold > 1.0) {
            throw new IllegalArgumentException("autoCompactThreshold must be in (0, 1]");
        }
        if (keepRecentTokens < 1) {
            throw new IllegalArgumentException("keepRecentTokens must be >= 1");
        }
        if (keepRecentTurns < 1) {
            throw new IllegalArgumentException("keepRecentTurns must be >= 1");
        }
        summaryMode = normalizeSummaryMode(summaryMode);
    }

    /** Returns credential-free local demonstration settings. */
    public static RuntimeConfig demo() {
        return new RuntimeConfig(
                DEMO_MODE,
                "demo",
                DEMO_API,
                DEMO_MODEL,
                "",
                ThinkingLevel.MEDIUM,
                DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "DEMO_API_KEY");
    }

    /** Maps Starter, demo, and optional environment compaction properties into one validated route. */
    public static RuntimeConfig from(JaAgentProperties properties, DemoProperties demoProperties) {
        return from(properties, demoProperties, null);
    }

    /** Maps Starter, demo, and extra compaction properties from the Spring environment. */
    public static RuntimeConfig from(
            JaAgentProperties properties,
            DemoProperties demoProperties,
            org.springframework.core.env.Environment environment) {
        Objects.requireNonNull(properties, "properties");
        Objects.requireNonNull(demoProperties, "demoProperties");
        JaAgentProperties.ModelProperties model = properties.getModel();
        JaAgentProperties.CompactionProperties compaction = properties.getCompaction();
        boolean autoCompactEnabled = envBoolean(
                environment, "ja.agent.compaction.enabled", DEFAULT_AUTO_COMPACT_ENABLED);
        int contextWindowTokens = compaction.getContextWindowTokens();
        int outputReserveTokens = compaction.getOutputReserveTokens();
        double autoCompactThreshold = compaction.getAutoCompactThreshold();
        int keepRecentTokens = envInt(
                environment, "ja.agent.compaction.keep-recent-tokens", DEFAULT_KEEP_RECENT_TOKENS);
        int keepRecentTurns = Math.max(1, compaction.getKeepRecentTurns());
        String summaryMode = normalizeSummaryMode(envString(
                environment, "ja.agent.compaction.summary.mode", DEFAULT_SUMMARY_MODE));
        boolean observationPruningEnabled = envBoolean(
                environment,
                "ja.agent.compaction.pruning.enabled",
                DEFAULT_OBSERVATION_PRUNING_ENABLED);
        boolean overflowRecoveryEnabled = envBoolean(
                environment,
                "ja.agent.compaction.overflow-recovery.enabled",
                DEFAULT_OVERFLOW_RECOVERY_ENABLED);

        String requestedMode = demoProperties.getMode();
        String configuredApi = model.getApi() == null || model.getApi().isBlank()
                ? ModelApi.OPENAI_COMPLETIONS
                : model.getApi();
        boolean demo = DEMO_MODE.equalsIgnoreCase(normalizeRequestedMode(requestedMode))
                || DEMO_API.equalsIgnoreCase(configuredApi.trim());
        if (demo) {
            return new RuntimeConfig(
                    DEMO_MODE,
                    "demo",
                    DEMO_API,
                    DEMO_MODEL,
                    "",
                    model.getThinkingLevel() == null ? ThinkingLevel.MEDIUM : model.getThinkingLevel(),
                    properties.getSystemPrompt() == null || properties.getSystemPrompt().isBlank()
                            ? DEFAULT_PROMPT
                            : properties.getSystemPrompt(),
                    properties.getToolExecutionMode(),
                    properties.getMaxTurns() <= 0 ? 12 : properties.getMaxTurns(),
                    "DEMO_API_KEY",
                    autoCompactEnabled,
                    contextWindowTokens,
                    outputReserveTokens,
                    autoCompactThreshold,
                    keepRecentTokens,
                    keepRecentTurns,
                    summaryMode,
                    observationPruningEnabled,
                    overflowRecoveryEnabled);
        }

        String api = configuredApi.trim().toLowerCase(Locale.ROOT);
        String rawProvider = model.getProvider() == null ? "" : model.getProvider().trim();
        String rawName = model.getName() == null ? "" : model.getName().trim();
        String rawBaseUrl = model.getBaseUrl() == null ? "" : model.getBaseUrl().trim();
        String provider;
        String name;
        String endpoint;
        if (rawProvider.isEmpty() && rawName.isEmpty() && rawBaseUrl.isEmpty()
                && ModelApi.OPENAI_COMPLETIONS.equals(api)) {
            // Zero-config OpenAI-compatible start uses the coherent local Magpie preset.
            provider = "magpie";
            name = DEFAULT_MAGPIE_MODEL;
            endpoint = DEFAULT_MAGPIE_ENDPOINT;
        } else {
            provider = rawProvider.isEmpty() ? defaultProvider(api) : rawProvider;
            name = rawName.isEmpty() ? defaultModel(provider, api) : rawName;
            endpoint = rawBaseUrl.isEmpty() ? defaultEndpoint(provider, api) : rawBaseUrl;
        }
        String prompt = properties.getSystemPrompt() == null || properties.getSystemPrompt().isBlank()
                ? DEFAULT_PROMPT
                : properties.getSystemPrompt();
        ThinkingLevel thinking = model.getThinkingLevel() == null
                ? ThinkingLevel.HIGH
                : model.getThinkingLevel();
        ToolExecutionMode executionMode = properties.getToolExecutionMode() == null
                ? ToolExecutionMode.PARALLEL
                : properties.getToolExecutionMode();
        String credentialId = model.getCredentialId() == null || model.getCredentialId().isBlank()
                ? defaultCredentialId(provider)
                : model.getCredentialId();
        return new RuntimeConfig(
                LIVE_MODE,
                provider,
                api,
                name,
                endpoint,
                thinking,
                prompt,
                executionMode,
                properties.getMaxTurns() <= 0 ? 12 : properties.getMaxTurns(),
                credentialId,
                autoCompactEnabled,
                contextWindowTokens,
                outputReserveTokens,
                autoCompactThreshold,
                keepRecentTokens,
                keepRecentTurns,
                summaryMode,
                observationPruningEnabled,
                overflowRecoveryEnabled);
    }

    /** Returns whether this configuration selects the local simulated provider. */
    public boolean isDemo() {
        return DEMO_MODE.equals(mode) || DEMO_API.equals(api);
    }

    /** Returns the route-scoped environment credential name for a provider. */
    public static String defaultCredentialId(String provider) {
        return switch (provider == null ? "" : provider.toLowerCase(Locale.ROOT)) {
            case "magpie" -> "MAGPIE_API_KEY";
            case "anthropic" -> "ANTHROPIC_API_KEY";
            case "deepseek" -> "DEEPSEEK_API_KEY";
            case "google", "gemini" -> "GEMINI_API_KEY";
            case "demo" -> "DEMO_API_KEY";
            default -> "OPENAI_API_KEY";
        };
    }

    /** Returns a provider label when a protocol is changed without an explicit provider. */
    public static String defaultProvider(String api) {
        return switch (api) {
            case DEMO_API -> "demo";
            case ModelApi.ANTHROPIC_MESSAGES -> "anthropic";
            case ModelApi.GOOGLE_GEMINI -> "google";
            default -> "openai";
        };
    }

    /** Returns a usable model label for a newly selected provider route. */
    public static String defaultModel(String provider, String api) {
        if (DEMO_API.equals(api)) {
            return DEMO_MODEL;
        }
        if ("magpie".equalsIgnoreCase(provider)) {
            return DEFAULT_MAGPIE_MODEL;
        }
        if ("deepseek".equalsIgnoreCase(provider)) {
            return "deepseek-chat";
        }
        if (ModelApi.ANTHROPIC_MESSAGES.equals(api)) {
            return "claude-3-5-sonnet-latest";
        }
        if (ModelApi.GOOGLE_GEMINI.equals(api)) {
            return "gemini-2.5-flash";
        }
        return "gpt-4.1-mini";
    }

    /**
     * Returns the conventional provider base URL used when no URL was supplied.
     *
     * <p>Unknown/custom providers fail fast instead of silently targeting the official OpenAI
     * host, preventing credentials and requests from being sent to an unintended destination.
     */
    public static String defaultEndpoint(String provider, String api) {
        String normalizedProvider = provider == null ? "" : provider.trim().toLowerCase(Locale.ROOT);
        return switch (normalizedProvider) {
            case "magpie" -> DEFAULT_MAGPIE_ENDPOINT;
            case "deepseek" -> ModelApi.ANTHROPIC_MESSAGES.equals(api)
                    ? "https://api.deepseek.com/anthropic"
                    : "https://api.deepseek.com/v1";
            case "openai" -> "https://api.openai.com/v1";
            case "anthropic" -> "https://api.anthropic.com/v1";
            case "google", "gemini" -> "https://generativelanguage.googleapis.com/v1beta";
            case "demo" -> "";
            default -> throw new IllegalArgumentException(
                    "Base URL is required for custom provider: " + provider);
        };
    }

    /** Normalizes the two public mode values without accepting silent typos. */
    private static String normalizeRequestedMode(String mode) {
        if (mode == null || mode.isBlank()) {
            return LIVE_MODE;
        }
        String normalized = mode.trim().toLowerCase(Locale.ROOT);
        if ("real".equals(normalized)) {
            return LIVE_MODE;
        }
        if (!LIVE_MODE.equals(normalized) && !DEMO_MODE.equals(normalized)) {
            throw new IllegalArgumentException("Unsupported mode: " + mode);
        }
        return normalized;
    }

    /** Keeps the protocol authoritative while constraining the public mode value. */
    private static String normalizeMode(String mode, String api) {
        String normalized = normalizeRequestedMode(mode);
        return DEMO_API.equals(api) || DEMO_MODE.equals(normalized) ? DEMO_MODE : LIVE_MODE;
    }

    /** Normalizes and validates the compaction summarization mode. */
    public static String normalizeSummaryMode(String value) {
        if (value == null || value.isBlank()) {
            return DEFAULT_SUMMARY_MODE;
        }
        String normalized = value.trim().toLowerCase(Locale.ROOT);
        if (!SUPPORTED_SUMMARY_MODES.contains(normalized)) {
            throw new IllegalArgumentException(
                    "Unsupported summaryMode: " + value + " (expected auto, model, or deterministic)");
        }
        return normalized;
    }

    /** Reads a boolean property from the optional Spring environment without failing when absent. */
    private static boolean envBoolean(
            org.springframework.core.env.Environment environment, String key, boolean fallback) {
        return environment == null ? fallback : environment.getProperty(key, Boolean.class, fallback);
    }

    /** Reads an integer property from the optional Spring environment without failing when absent. */
    private static int envInt(
            org.springframework.core.env.Environment environment, String key, int fallback) {
        return environment == null ? fallback : environment.getProperty(key, Integer.class, fallback);
    }

    /** Reads a string property from the optional Spring environment without failing when absent. */
    private static String envString(
            org.springframework.core.env.Environment environment, String key, String fallback) {
        return environment == null ? fallback : environment.getProperty(key, String.class, fallback);
    }

    /** Returns a required trimmed value with a transport-specific size bound. */
    private static String requireText(String value, String field, int maximumLength) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must not be blank");
        }
        String trimmed = value.trim();
        if (trimmed.length() > maximumLength) {
            throw new IllegalArgumentException(field + " is too long");
        }
        return trimmed;
    }
}
