/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.ai.domain.spi.CredentialResolver;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import org.springframework.core.env.Environment;

/**
 * Route-bound, in-memory credential resolver with environment and loopback-only Pi fallbacks.
 *
 * <p>The resolver never writes credential material and never includes it in diagnostic strings.
 * A provider call can resolve only the currently active route, preventing an old runtime generation
 * from accidentally using a newly selected provider's credential.
 *
 * @author kongweiguang
 */
public final class DemoCredentialResolver implements CredentialResolver {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final long MAX_LOCAL_AUTH_BYTES = 1_000_000L;
    private static final Set<String> GENERIC_ENVIRONMENT_KEYS =
            Set.of("JA_LLM_API_KEY", "MAGPIE_API_KEY", "OPENAI_API_KEY");
    private static final Set<String> LOOPBACK_HOSTS =
            Set.of("127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1");

    private final DemoProperties properties;
    private final Environment environment;
    private final Object stateLock = new Object();
    private volatile State state = new State(Secret.EMPTY, null);

    /** Creates the resolver with Spring's environment abstraction for deterministic tests. */
    public DemoCredentialResolver(DemoProperties properties, Environment environment) {
        this.properties = Objects.requireNonNull(properties, "properties");
        this.environment = Objects.requireNonNull(environment, "environment");
    }

    /** Binds subsequent provider resolution to one non-secret immutable route. */
    public void useRoute(RuntimeConfig config) {
        RuntimeConfig route = Objects.requireNonNull(config, "config");
        synchronized (stateLock) {
            State current = state;
            state = new State(current.explicit(), route);
        }
    }

    /**
     * Resolves a provider credential only when the caller's credential id matches the active route.
     *
     * <p>Manual memory credentials precede environment values; the local Pi file is always last.
     */
    @Override
    public Optional<String> resolve(String credentialId) {
        State snapshot = state;
        RuntimeConfig route = snapshot.route();
        if (route == null || !Objects.equals(route.credentialId(), credentialId) || route.isDemo()) {
            return Optional.empty();
        }
        return present(resolveFor(
                route, snapshot.explicit(), properties.isReadLocalPiAuth(), environment));
    }

    /** Applies a manual credential change without returning or logging the secret. */
    public void configure(String credentialId, String apiKey, boolean clearApiKey) {
        synchronized (stateLock) {
            State current = state;
            Secret next = nextExplicit(current.explicit(), credentialId, apiKey, clearApiKey);
            state = new State(next, current.route());
        }
    }

    /**
     * Computes an immutable route-scoped credential snapshot without mutating active state.
     *
     * <p>Runtime swaps prepare and build their replacement generation from this snapshot first,
     * then commit only after construction succeeds, so a failed hot swap leaves both the published
     * runtime and credential state untouched.
     */
    public RouteScopedCredentials prepare(
            RuntimeConfig route, String apiKey, boolean clearApiKey) {
        RuntimeConfig boundRoute = Objects.requireNonNull(route, "route");
        synchronized (stateLock) {
            State current = state;
            Secret next = nextExplicit(
                    current.explicit(), boundRoute.credentialId(), apiKey, clearApiKey);
            return new RouteScopedCredentials(
                    environment, boundRoute, next, properties.isReadLocalPiAuth());
        }
    }

    /** Commits a previously prepared snapshot as the active mutable resolver state. */
    public void commit(RouteScopedCredentials snapshot) {
        Objects.requireNonNull(snapshot, "snapshot");
        synchronized (stateLock) {
            state = new State(snapshot.explicit, snapshot.route);
        }
    }

    /** Atomically prepares and commits a route-scoped credential snapshot. */
    public RouteScopedCredentials bind(
            RuntimeConfig route, String apiKey, boolean clearApiKey) {
        RouteScopedCredentials snapshot = prepare(route, apiKey, clearApiKey);
        commit(snapshot);
        return snapshot;
    }

    /** Returns only presence, source, and a fixed mask for the public configuration response. */
    public CredentialStatus status(RuntimeConfig config) {
        State snapshot = state;
        return statusFor(config, snapshot.explicit(), properties.isReadLocalPiAuth(), environment);
    }

    /** Resolves one credential for a frozen route and manual-secret snapshot. */
    private static Resolution resolveFor(
            RuntimeConfig config,
            Secret explicit,
            boolean readLocalPiAuth,
            Environment environment) {
        if (explicit != Secret.EMPTY && Objects.equals(explicit.credentialId(), config.credentialId())) {
            return new Resolution(explicit.value(), Source.MANUAL);
        }
        for (String name : environmentCandidates(config)) {
            String value = environment.getProperty(name);
            if (value != null && !value.isBlank()) {
                return new Resolution(value, Source.ENV);
            }
        }
        if (readLocalPiAuth
                && "magpie".equals(config.provider())
                && isLoopbackEndpoint(config.endpoint())) {
            String value = readLocalPiCredential();
            if (value != null) {
                return new Resolution(value, Source.LOCAL_PI);
            }
        }
        return Resolution.EMPTY;
    }

    /** Projects a frozen route resolution into a safe public credential status. */
    private static CredentialStatus statusFor(
            RuntimeConfig config,
            Secret explicit,
            boolean readLocalPiAuth,
            Environment environment) {
        if (config.isDemo()) {
            return CredentialStatus.none();
        }
        Resolution resolution = resolveFor(config, explicit, readLocalPiAuth, environment);
        if (resolution.value() == null) {
            return CredentialStatus.none();
        }
        return new CredentialStatus(
                true,
                resolution.source().wireValue,
                maskValue(resolution.value()));
    }

    /** Returns a present non-blank resolved value without exposing it in diagnostics. */
    private static Optional<String> present(Resolution resolution) {
        String value = resolution.value();
        return value == null || value.isBlank() ? Optional.empty() : Optional.of(value);
    }

    /** Computes the next explicit secret while preserving the route-bound clearing rule. */
    private static Secret nextExplicit(
            Secret current, String credentialId, String apiKey, boolean clearApiKey) {
        if (clearApiKey) {
            return Secret.EMPTY;
        }
        if (apiKey != null) {
            return apiKey.isBlank() ? Secret.EMPTY : new Secret(credentialId, apiKey);
        }
        if (current != Secret.EMPTY && !Objects.equals(current.credentialId(), credentialId)) {
            return Secret.EMPTY;
        }
        return current;
    }

    /**
     * Builds a route-aware environment priority list so one vendor's key is not sent to another.
     *
     * <p>For the default Magpie route the order is exactly JA_LLM_API_KEY, MAGPIE_API_KEY, then
     * OPENAI_API_KEY. Provider-specific keys precede the generic OpenAI fallback on other routes.
     */
    private static Set<String> environmentCandidates(RuntimeConfig config) {
        Set<String> names = new LinkedHashSet<>();
        names.add("JA_LLM_API_KEY");
        if ("magpie".equals(config.provider())) {
            names.add("MAGPIE_API_KEY");
        }
        if (!GENERIC_ENVIRONMENT_KEYS.contains(config.credentialId())) {
            names.add(config.credentialId());
        }
        if (isOpenAiFamily(config)) {
            names.add("OPENAI_API_KEY");
        }
        names.add(config.credentialId());
        return names;
    }

    /** Returns whether the route uses an OpenAI-compatible authorization convention. */
    private static boolean isOpenAiFamily(RuntimeConfig config) {
        return config.api().startsWith("openai-")
                || "magpie".equals(config.provider())
                || "deepseek".equals(config.provider())
                || "openai".equals(config.provider());
    }

    /**
     * Reads the local Magpie key on demand, with a hard file-size bound and no failure-details log.
     *
     * <p>The caller has already enforced the feature flag, provider, and loopback endpoint. The
     * provider's own baseUrl, when present, must also be loopback before its key can be used.
     */
    private static String readLocalPiCredential() {
        String userHome = System.getProperty("user.home");
        if (userHome == null || userHome.isBlank()) {
            return null;
        }
        Path path = Path.of(userHome, ".pi", "agent", "models.json");
        try {
            if (!Files.isRegularFile(path) || Files.size(path) > MAX_LOCAL_AUTH_BYTES) {
                return null;
            }
            try (InputStream input = Files.newInputStream(path)) {
                JsonNode magpie = JSON.readTree(input).path("providers").path("magpie");
                if (!magpie.isObject()) {
                    return null;
                }
                JsonNode baseUrl = magpie.path("baseUrl");
                if (!baseUrl.isMissingNode()
                        && (!baseUrl.isTextual() || !isLoopbackEndpoint(baseUrl.textValue()))) {
                    return null;
                }
                JsonNode apiKey = magpie.path("apiKey");
                if (!apiKey.isTextual() || apiKey.textValue().isBlank()) {
                    return null;
                }
                return apiKey.textValue();
            }
        } catch (IOException | RuntimeException ignored) {
            // Authentication fallback is optional; never log file content, paths, or parsed values.
            return null;
        }
    }

    /** Restricts local file fallback to literal loopback hosts without performing DNS lookups. */
    private static boolean isLoopbackEndpoint(String endpoint) {
        if (endpoint == null || endpoint.isBlank()) {
            return false;
        }
        try {
            String host = URI.create(endpoint.trim()).getHost();
            if (host == null) {
                return false;
            }
            String normalized = host.replace("[", "").replace("]", "").toLowerCase(Locale.ROOT);
            return LOOPBACK_HOSTS.contains(normalized);
        } catch (IllegalArgumentException ignored) {
            return false;
        }
    }

    /** Returns a fixed mask that retains no secret substring beyond the conventional sk- prefix. */
    private static String maskValue(String secret) {
        return secret != null && secret.startsWith("sk-") ? "sk-****" : "****";
    }

    /** Public non-secret credential projection. */
    public record CredentialStatus(boolean hasApiKey, String apiKeySource, String apiKeyMask) {
        /** Creates the explicit no-credential response. */
        public static CredentialStatus none() {
            return new CredentialStatus(false, Source.NONE.wireValue, "");
        }

        /** Validates the non-secret response fields. */
        public CredentialStatus {
            Objects.requireNonNull(apiKeySource, "apiKeySource");
            Objects.requireNonNull(apiKeyMask, "apiKeyMask");
        }
    }

    /** Credential origin values frozen by the REST contract. */
    private enum Source {
        MANUAL("manual"),
        ENV("env"),
        LOCAL_PI("local-pi"),
        NONE("none");

        private final String wireValue;

        /** Captures the exact public wire value. */
        Source(String wireValue) {
            this.wireValue = wireValue;
        }
    }

    /** Immutable active route and manual secret state swapped as one reference. */
    private record State(Secret explicit, RuntimeConfig route) {
    }

    /**
     * Immutable route-scoped credential view safe to bind into one provider registry generation.
     *
     * <p>It captures the route, manual secret, and local-Pi policy at prepare time so a later hot
     * swap cannot resolve a new route's manual key against an older model request. Environment and
     * local-Pi fallbacks are still read lazily for the captured route only.
     */
    public static final class RouteScopedCredentials implements CredentialResolver {
        private final Environment environment;
        private final RuntimeConfig route;
        private final Secret explicit;
        private final boolean readLocalPiAuth;

        /** Captures one immutable credential boundary for a single runtime generation. */
        private RouteScopedCredentials(
                Environment environment,
                RuntimeConfig route,
                Secret explicit,
                boolean readLocalPiAuth) {
            this.environment = environment;
            this.route = route;
            this.explicit = explicit;
            this.readLocalPiAuth = readLocalPiAuth;
        }

        /** Resolves a credential only for the captured route's credential id. */
        @Override
        public Optional<String> resolve(String credentialId) {
            if (route.isDemo() || !Objects.equals(route.credentialId(), credentialId)) {
                return Optional.empty();
            }
            return present(resolveFor(route, explicit, readLocalPiAuth, environment));
        }

        /** Returns the non-secret credential status for the captured route. */
        public CredentialStatus status() {
            return statusFor(route, explicit, readLocalPiAuth, environment);
        }

        /** Keeps diagnostics free of credential values and mutable route details. */
        @Override
        public String toString() {
            return "RouteScopedCredentials(provider=" + route.provider()
                    + ", api=" + route.api()
                    + ", hasManual=" + (explicit != Secret.EMPTY) + ")";
        }
    }

    /** Redacted secret holder; its diagnostic form is safe even if accidentally logged. */
    private record Secret(String credentialId, String value) {
        private static final Secret EMPTY = new Secret("", "");

        private Secret {
            Objects.requireNonNull(credentialId, "credentialId");
            Objects.requireNonNull(value, "value");
        }

        @Override
        public String toString() {
            return "Secret(<redacted>)";
        }
    }

    /** Internal resolution result with an explicitly redacted diagnostic form. */
    private record Resolution(String value, Source source) {
        private static final Resolution EMPTY = new Resolution(null, Source.NONE);

        @Override
        public String toString() {
            return "Resolution(source=" + source.wireValue + ", present=" + (value != null) + ")";
        }
    }
}
