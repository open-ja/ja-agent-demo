/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.kongweiguang.ja.ai.model.ModelRef;
import io.github.kongweiguang.ja.ai.spi.CredentialResolver;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import org.springframework.core.env.Environment;

/**
 * Route-bound, in-memory credential resolver with environment and exact-origin Pi fallbacks.
 *
 * <p>The resolver never writes credential material and never includes it in diagnostic strings.
 * A provider call can resolve only the currently active route, preventing an old runtime generation
 * from accidentally using a newly selected provider's credential. Manual secrets are bound to an
 * exact {@link CredentialScope} (provider + api + normalizedOrigin + credentialId); any scope
 * change drops the old secret unless a replacement key is supplied in the same request.
 *
 * @author kongweiguang
 */
public final class DemoCredentialResolver implements CredentialResolver {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final long MAX_LOCAL_AUTH_BYTES = 1_000_000L;

    /** Exact trusted canonical origins allowed to receive automatic environment secrets. */
    private static final String OPENAI_ORIGIN = "https://api.openai.com:443";
    private static final String ANTHROPIC_ORIGIN = "https://api.anthropic.com:443";
    private static final String DEEPSEEK_ORIGIN = "https://api.deepseek.com:443";
    private static final String GEMINI_ORIGIN = "https://generativelanguage.googleapis.com:443";
    private static final String DEFAULT_MAGPIE_ORIGIN = "http://127.0.0.1:3425";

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
        useRoute(safeResolveRoute(Objects.requireNonNull(config, "config")));
    }

    /** Binds subsequent provider resolution to one pre-resolved route, dropping incompatible secrets. */
    void useRoute(ResolvedRoute resolved) {
        Objects.requireNonNull(resolved, "resolved");
        synchronized (stateLock) {
            State current = state;
            Secret next = retainCompatibleExplicit(current.explicit(), resolved);
            state = new State(next, resolved);
        }
    }

    /** Retains the committed manual secret only when the next live route matches its exact scope. */
    private static Secret retainCompatibleExplicit(Secret current, ResolvedRoute resolved) {
        if (current == Secret.EMPTY || resolved == null) {
            return Secret.EMPTY;
        }
        RuntimeConfig config = resolved.config();
        if (config.isDemo() || config.isAnonymous()) {
            return Secret.EMPTY;
        }
        CredentialScope nextScope = scopeOf(resolved);
        return nextScope != null && current.scope().matches(nextScope)
                ? current
                : Secret.EMPTY;
    }

    /**
     * Resolves a provider credential only when the caller's credential id matches the active route.
     *
     * <p>Manual memory credentials precede environment values; the local Pi file is always last.
     */
    @Override
    public Optional<String> resolve(String credentialId) {
        State snapshot = state;
        ResolvedRoute route = snapshot.route();
        if (route == null
                || !Objects.equals(route.config().credentialId(), credentialId)
                || route.config().isDemo()
                || route.config().isAnonymous()) {
            return Optional.empty();
        }
        return present(resolveFor(
                route, snapshot.explicit(), properties.isReadLocalPiAuth(), environment));
    }

    /** Applies a manual credential change without returning or logging the secret. */
    public void configure(String credentialId, String apiKey, boolean clearApiKey) {
        synchronized (stateLock) {
            State current = state;
            CredentialScope scope = current.route() == null
                    ? null
                    : scopeOf(current.route());
            Secret next = nextExplicit(
                    current.explicit(), scope, credentialId, apiKey, clearApiKey);
            state = new State(next, current.route());
        }
    }

    /**
     * Applies a manual credential change bound to an explicit destination origin.
     *
     * <p>The origin is the normalized {@code scheme://host:port} of the resolved endpoint, so a
     * credential stored for one host is never silently reused when the endpoint moves to another
     * host even if provider and api stay identical.
     */
    public void configure(
            String credentialId, String apiKey, boolean clearApiKey, String normalizedOrigin) {
        synchronized (stateLock) {
            State current = state;
            ResolvedRoute route = current.route();
            CredentialScope scope = route == null
                    ? null
                    : CredentialScope.of(route.config(), normalizedOrigin);
            Secret next = nextExplicit(
                    current.explicit(), scope, credentialId, apiKey, clearApiKey);
            state = new State(next, current.route());
        }
    }

    /**
     * Computes an immutable route-scoped credential snapshot without mutating active state.
     *
     * <p>Convenience overload resolving {@code route} once via {@link RuntimeRouteFactory#resolveRoute}.
     */
    public RouteScopedCredentials prepare(
            RuntimeConfig route, String apiKey, boolean clearApiKey) {
        return prepare(RuntimeRouteFactory.resolveRoute(Objects.requireNonNull(route, "route")),
                apiKey, clearApiKey);
    }

    /**
     * Computes an immutable route-scoped credential snapshot from a pre-resolved route without
     * mutating active state.
     *
     * <p>Entering {@code demo} or {@code ANONYMOUS} mode always clears any committed manual
     * credential and rejects a newly supplied non-blank key so no invisible secret is retained.
     */
    RouteScopedCredentials prepare(
            ResolvedRoute resolved, String apiKey, boolean clearApiKey) {
        ResolvedRoute boundRoute = Objects.requireNonNull(resolved, "resolved");
        RuntimeConfig config = boundRoute.config();
        if (config.isDemo() || config.isAnonymous()) {
            if (apiKey != null && !apiKey.isBlank()) {
                throw new IllegalArgumentException(
                        config.isDemo()
                                ? "apiKey cannot be supplied in demo mode"
                                : "apiKey cannot be supplied when authenticationMode is ANONYMOUS");
            }
            return new RouteScopedCredentials(
                    environment, boundRoute, null, Secret.EMPTY, properties.isReadLocalPiAuth());
        }
        synchronized (stateLock) {
            State current = state;
            CredentialScope scope = scopeOf(boundRoute);
            Secret next = nextExplicit(
                    current.explicit(), scope, config.credentialId(), apiKey, clearApiKey);
            return new RouteScopedCredentials(
                    environment, boundRoute, scope, next, properties.isReadLocalPiAuth());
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
        return statusFor(
                safeResolveRoute(config), snapshot.explicit(), properties.isReadLocalPiAuth(), environment);
    }

    /** Resolves one credential for a frozen route and manual-secret snapshot. */
    private static Resolution resolveFor(
            ResolvedRoute route,
            Secret explicit,
            boolean readLocalPiAuth,
            Environment environment) {
        RuntimeConfig config = route.config();
        if (config.isDemo() || config.isAnonymous()) {
            return Resolution.EMPTY;
        }
        CredentialScope routeScope = scopeOf(route);
        if (explicit != Secret.EMPTY && explicit.scope().matches(routeScope)) {
            return new Resolution(explicit.value(), Source.MANUAL);
        }
        if (isTrustedEnvOrigin(route)) {
            for (String name : environmentCandidates(route)) {
                String value = environment.getProperty(name);
                if (value != null && !value.isBlank()) {
                    return new Resolution(value, Source.ENV);
                }
            }
        }
        if (readLocalPiAuth
                && "magpie".equals(config.provider())
                && isTrustedMagpieOrigin(route)) {
            String value = readLocalPiCredential(route);
            if (value != null) {
                return new Resolution(value, Source.LOCAL_PI);
            }
        }
        return Resolution.EMPTY;
    }

    /** Projects a frozen route resolution into a safe public credential status. */
    private static CredentialStatus statusFor(
            ResolvedRoute route,
            Secret explicit,
            boolean readLocalPiAuth,
            Environment environment) {
        if (route == null || route.config().isDemo() || route.config().isAnonymous()) {
            return CredentialStatus.none();
        }
        Resolution resolution = resolveFor(route, explicit, readLocalPiAuth, environment);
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

    /**
     * Computes the next explicit secret bound to an exact credential scope.
     *
     * <p>When the caller supplies no new key and the target scope differs from the scope the
     * current secret was stored under (provider OR api OR normalizedOrigin OR credentialId
     * changed), the old secret is cleared rather than silently forwarded. Supplying an explicit
     * key always re-binds it to the new scope.
     */
    private static Secret nextExplicit(
            Secret current,
            CredentialScope targetScope,
            String credentialId,
            String apiKey,
            boolean clearApiKey) {
        if (clearApiKey) {
            return Secret.EMPTY;
        }
        if (apiKey != null) {
            if (apiKey.isBlank()) {
                return Secret.EMPTY;
            }
            if (targetScope != null && credentialId != null
                    && !targetScope.credentialId().equals(credentialId.trim())) {
                throw new IllegalArgumentException(
                        "Supplied credentialId does not match the target route scope's credentialId");
            }
            CredentialScope scope = targetScope != null
                    ? targetScope
                    : new CredentialScope("", "", null, credentialId);
            return new Secret(scope, apiKey);
        }
        if (current != Secret.EMPTY && targetScope != null
                && !current.scope().matches(targetScope)) {
            return Secret.EMPTY;
        }
        return current;
    }

    /**
     * Builds a route-aware environment priority list so one vendor's key is not sent to another.
     *
     * <p>The universal {@code JA_LLM_API_KEY} and the route's own credential id are always
     * considered. For the exact configured Magpie origin the conventional {@code MAGPIE_API_KEY}
     * and {@code OPENAI_API_KEY} fallbacks are also allowed because the destination is a trusted
     * local OpenAI-compatible runtime. Vendor-specific keys are never added for a different
     * provider's canonical or custom remote route, preventing cross-provider secret leakage.
     */
    private static Set<String> environmentCandidates(ResolvedRoute route) {
        Set<String> names = new LinkedHashSet<>();
        names.add("JA_LLM_API_KEY");
        names.add(route.config().credentialId());
        if ("magpie".equals(route.config().provider()) && isTrustedMagpieOrigin(route)) {
            names.add("MAGPIE_API_KEY");
            names.add("OPENAI_API_KEY");
        }
        return names;
    }

    /**
     * Returns whether the resolved endpoint origin is an exact trusted canonical provider origin.
     *
     * <p>Environment secrets are only auto-sent to well-known vendor hosts with their exact
     * effective port, or the exact configured Magpie origin. Arbitrary ports and custom gateways
     * never receive an environment credential.
     */
    private static boolean isTrustedEnvOrigin(ResolvedRoute route) {
        String origin = normalizedOrigin(route);
        if (origin == null) {
            return false;
        }
        return switch (route.config().provider()) {
            case "openai" -> OPENAI_ORIGIN.equals(origin);
            case "anthropic" -> ANTHROPIC_ORIGIN.equals(origin);
            case "deepseek" -> DEEPSEEK_ORIGIN.equals(origin);
            case "google", "gemini" -> GEMINI_ORIGIN.equals(origin);
            case "magpie" -> isTrustedMagpieOrigin(route);
            default -> false;
        };
    }

    /**
     * Returns whether the route targets the exact configured Magpie origin (host + port).
     *
     * <p>Only the exact normalized origin configured for Magpie is trusted for local env/Pi
     * fallback. There is deliberately NO implicit {@code localhost} <-> {@code 127.0.0.1}
     * hostname alias: {@code http://localhost:3425} and {@code http://127.0.0.1:3425} are
     * distinct normalized origins, and a route targeting one must never receive credentials
     * intended for the other.
     */
    private static boolean isTrustedMagpieOrigin(ResolvedRoute route) {
        String origin = normalizedOrigin(route);
        return origin != null && origin.equals(configuredMagpieOrigin());
    }

    /** Returns the configured Magpie origin, defaulting to {@code http://127.0.0.1:3425}. */
    private static String configuredMagpieOrigin() {
        String endpoint = RuntimeConfig.DEFAULT_MAGPIE_ENDPOINT;
        try {
            URI uri = URI.create(endpoint);
            String scheme = uri.getScheme() == null ? "http" : uri.getScheme().toLowerCase(Locale.ROOT);
            String host = uri.getHost() == null ? "127.0.0.1" : uri.getHost().toLowerCase(Locale.ROOT);
            int port = uri.getPort();
            if (port < 0) {
                port = "https".equals(scheme) ? 443 : 80;
            }
            return scheme + "://" + host + ":" + port;
        } catch (IllegalArgumentException ignored) {
            return DEFAULT_MAGPIE_ORIGIN;
        }
    }

    /** Returns the normalized origin from a pre-resolved route without re-parsing URLs. */
    static String normalizedOrigin(ResolvedRoute route) {
        return route == null || route.config().isDemo() ? null : route.normalizedOrigin();
    }

    /**
     * Computes the normalized {@code scheme://host:port} origin of a route's resolved endpoint.
     *
     * <p>Delegates to {@link RuntimeRouteFactory#resolveRoute(RuntimeConfig)} so Gemini
     * {@code {model}} / {@code {modelId}} templates keep their canonical origin. Returns null
     * for demo or unparseable endpoints.
     */
    static String normalizedOrigin(RuntimeConfig config) {
        ResolvedRoute resolved = safeResolveRoute(config);
        return resolved == null ? null : normalizedOrigin(resolved);
    }

    /** Resolves a route safely for optional lookup paths that return null on invalid endpoints. */
    private static ResolvedRoute safeResolveRoute(RuntimeConfig config) {
        if (config == null) {
            return null;
        }
        try {
            return RuntimeRouteFactory.resolveRoute(config);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    /** Builds the exact credential scope for a pre-resolved route. */
    private static CredentialScope scopeOf(ResolvedRoute route) {
        if (route == null || route.config().isDemo()) {
            return null;
        }
        return CredentialScope.of(route.config(), normalizedOrigin(route));
    }

    /**
     * Reads the local Magpie key on demand, with a hard file-size bound and no failure-details log.
     *
     * <p>The caller has already enforced the feature flag, provider, and exact trusted Magpie
     * origin on the requested route. The provider's own {@code baseUrl} must be present,
     * textual, non-blank, and normalize to the exact same origin as the requested route — no
     * hostname aliasing — before its key can be used.
     */
    private static String readLocalPiCredential(ResolvedRoute route) {
        String userHome = System.getProperty("user.home");
        if (userHome == null || userHome.isBlank()) {
            return null;
        }
        String routeOrigin = normalizedOrigin(route);
        if (routeOrigin == null) {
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
                if (!baseUrl.isTextual() || baseUrl.textValue().isBlank()) {
                    return null;
                }
                String baseUrlOrigin = normalizedOriginFromUrl(baseUrl.asText());
                if (baseUrlOrigin == null || !baseUrlOrigin.equals(routeOrigin)) {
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

    /** Normalizes an arbitrary URL to its {@code scheme://host:port} origin, or null. */
    private static String normalizedOriginFromUrl(String url) {
        if (url == null || url.isBlank()) {
            return null;
        }
        try {
            URI uri = URI.create(url.trim());
            String scheme = uri.getScheme() == null
                    ? ""
                    : uri.getScheme().toLowerCase(Locale.ROOT);
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                return null;
            }
            host = host.toLowerCase(Locale.ROOT);
            int port = uri.getPort();
            if (port < 0) {
                port = "https".equals(scheme) ? 443 : 80;
            }
            return scheme + "://" + host + ":" + port;
        } catch (IllegalArgumentException ignored) {
            return null;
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
    private record State(Secret explicit, ResolvedRoute route) {
    }

    /**
     * Immutable route-scoped credential view safe to bind into one provider registry generation.
     *
     * <p>It captures the route, exact credential scope, manual secret, and local-Pi policy at
     * prepare time so a later hot swap cannot resolve a new route's manual key against an older
     * model request. Environment and local-Pi fallbacks are still read lazily for the captured
     * route only.
     */
    public static final class RouteScopedCredentials implements CredentialResolver {
        private final Environment environment;
        private final ResolvedRoute route;
        private final CredentialScope scope;
        private final Secret explicit;
        private final boolean readLocalPiAuth;

        /** Captures one immutable credential boundary for a single runtime generation. */
        private RouteScopedCredentials(
                Environment environment,
                ResolvedRoute route,
                CredentialScope scope,
                Secret explicit,
                boolean readLocalPiAuth) {
            this.environment = environment;
            this.route = route;
            this.scope = scope;
            this.explicit = explicit;
            this.readLocalPiAuth = readLocalPiAuth;
        }

        /** Resolves a credential only for the captured route's credential id. */
        @Override
        public Optional<String> resolve(String credentialId) {
            RuntimeConfig config = route.config();
            if (config.isDemo()
                    || config.isAnonymous()
                    || !Objects.equals(config.credentialId(), credentialId)) {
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
            return "RouteScopedCredentials(provider=" + route.config().provider()
                    + ", api=" + route.config().api()
                    + ", hasManual=" + (explicit != Secret.EMPTY) + ")";
        }
    }

    /** Redacted secret holder bound to an exact credential scope; diagnostics stay safe. */
    private record Secret(CredentialScope scope, String value) {
        private static final Secret EMPTY = new Secret(null, "");

        private Secret {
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
