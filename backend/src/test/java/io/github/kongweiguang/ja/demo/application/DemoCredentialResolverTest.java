/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertEquals;

import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.env.MockEnvironment;

/**
 * Offline security tests for route-bound manual, environment, and exact-origin Pi fallbacks.
 *
 * @author kongweiguang
 */
class DemoCredentialResolverTest {
    private static final String LOCAL_KEY = "sk-test-local-pi-not-real-0001";
    private static final String OPENAI_KEY = "sk-test-openai-not-real-0002";
    private static final String MAGPIE_KEY = "sk-test-magpie-not-real-0003";
    private static final String UNIVERSAL_KEY = "sk-test-universal-not-real-0004";
    private static final String MANUAL_KEY = "sk-test-manual-not-real-0005";
    private static final String LOCAL_ENDPOINT = "http://127.0.0.1:3425/v1";

    @TempDir
    Path temporaryHome;

    private String originalUserHome;

    /** Isolates the local auth filename under a JUnit temporary home. */
    @BeforeEach
    void isolateUserHome() {
        originalUserHome = System.getProperty("user.home");
        System.setProperty("user.home", temporaryHome.toString());
    }

    /** Restores the real home so no subsequent test can read the temporary credential fixture. */
    @AfterEach
    void restoreUserHome() {
        if (originalUserHome == null) {
            System.clearProperty("user.home");
        } else {
            System.setProperty("user.home", originalUserHome);
        }
    }

    /** Verifies manual > JA > Magpie > OpenAI > local-pi and active-route binding. */
    @Test
    void credentialPriorityAndRouteBindingAreEnforced() throws IOException {
        writeModelsJson(LOCAL_ENDPOINT);
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);
        RuntimeConfig config = config(LOCAL_ENDPOINT);
        resolver.useRoute(config);

        assertThat(resolver.resolve(config.credentialId())).contains(LOCAL_KEY);
        DemoCredentialResolver.CredentialStatus localStatus = resolver.status(config);
        assertThat(localStatus.apiKeySource()).isEqualTo("local-pi");
        assertThat(localStatus.apiKeyMask()).isEqualTo("sk-****");
        assertThat(localStatus.toString()).doesNotContain(LOCAL_KEY);

        environment.setProperty("OPENAI_API_KEY", OPENAI_KEY);
        assertThat(resolver.resolve(config.credentialId())).contains(OPENAI_KEY);
        environment.setProperty("MAGPIE_API_KEY", MAGPIE_KEY);
        assertThat(resolver.resolve(config.credentialId())).contains(MAGPIE_KEY);
        environment.setProperty("JA_LLM_API_KEY", UNIVERSAL_KEY);
        assertThat(resolver.resolve(config.credentialId())).contains(UNIVERSAL_KEY);
        assertThat(resolver.status(config).apiKeySource()).isEqualTo("env");

        resolver.configure(config.credentialId(), MANUAL_KEY, false);
        assertThat(resolver.resolve(config.credentialId())).contains(MANUAL_KEY);
        assertThat(resolver.status(config).apiKeySource()).isEqualTo("manual");
        assertThat(resolver.status(config).toString()).doesNotContain(MANUAL_KEY);
        assertThat(resolver.resolve("OPENAI_API_KEY")).isEmpty();

        resolver.configure(config.credentialId(), null, true);
        assertThat(resolver.resolve(config.credentialId())).contains(UNIVERSAL_KEY);
    }

    /** Verifies route-scoped snapshots stay isolated across prepare/commit hot-swap boundaries. */
    @Test
    void routeScopedSnapshotsStayIsolatedAcrossBindingChanges() {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);
        RuntimeConfig first = config(LOCAL_ENDPOINT);
        RuntimeConfig second = config("http://127.0.0.1:4525/v1");
        String secondKey = "sk-test-second-not-real-0006";

        DemoCredentialResolver.RouteScopedCredentials firstSnapshot =
                resolver.bind(first, MANUAL_KEY, false);
        DemoCredentialResolver.RouteScopedCredentials prepared =
                resolver.prepare(second, secondKey, false);

        assertThat(resolver.resolve(first.credentialId())).contains(MANUAL_KEY);
        assertThat(firstSnapshot.resolve(first.credentialId())).contains(MANUAL_KEY);
        assertThat(firstSnapshot.status().apiKeySource()).isEqualTo("manual");
        assertThat(prepared.resolve(second.credentialId())).contains(secondKey);

        resolver.commit(prepared);

        assertThat(firstSnapshot.resolve(first.credentialId())).contains(MANUAL_KEY);
        assertThat(firstSnapshot.status().apiKeySource()).isEqualTo("manual");
        assertThat(prepared.resolve(second.credentialId())).contains(secondKey);
        assertThat(prepared.status().apiKeySource()).isEqualTo("manual");
        assertThat(resolver.resolve(second.credentialId())).contains(secondKey);
        assertThat(firstSnapshot.resolve("OPENAI_API_KEY")).isEmpty();
        assertThat(prepared.resolve("OPENAI_API_KEY")).isEmpty();
        assertThat(firstSnapshot.toString()).doesNotContain(MANUAL_KEY, secondKey);
        assertThat(prepared.toString()).doesNotContain(MANUAL_KEY, secondKey);
        assertThat(firstSnapshot.status().toString()).doesNotContain(MANUAL_KEY, secondKey);
        assertThat(prepared.status().toString()).doesNotContain(MANUAL_KEY, secondKey);
    }

    /** Verifies feature-flag, exact-origin, provider-baseUrl, and remote-endpoint restrictions. */
    @Test
    void localPiFallbackRejectsRemoteRoutesAndRemoteProviderDefinitions() throws IOException {
        writeModelsJson(LOCAL_ENDPOINT);
        DemoProperties properties = new DemoProperties();
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(properties, environment);

        RuntimeConfig remote = config("https://example.com/v1");
        resolver.useRoute(remote);
        assertThat(resolver.resolve(remote.credentialId())).isEmpty();
        assertThat(resolver.status(remote).apiKeySource()).isEqualTo("none");

        properties.setReadLocalPiAuth(false);
        RuntimeConfig local = config(LOCAL_ENDPOINT);
        resolver.useRoute(local);
        assertThat(resolver.resolve(local.credentialId())).isEmpty();

        properties.setReadLocalPiAuth(true);
        writeModelsJson("https://example.com/v1");
        assertThat(resolver.resolve(local.credentialId())).isEmpty();
        assertThat(resolver.status(local).hasApiKey()).isFalse();
    }

    /**
     * Verifies that changing the endpoint origin without supplying a new explicit API key
     * invalidates the previous origin's manual credential instead of silently forwarding it.
     */
    @Test
    void changingEndpointOriginInvalidatesOldManualCredential() {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig originA = config("http://127.0.0.1:3425/v1");
        RuntimeConfig originB = config("http://127.0.0.1:4525/v1");

        // Store a manual credential bound to origin A.
        resolver.bind(originA, MANUAL_KEY, false);
        assertThat(resolver.resolve(originA.credentialId())).contains(MANUAL_KEY);

        // Switch to origin B without supplying a new key: the old credential must NOT be reused.
        DemoCredentialResolver.RouteScopedCredentials prepared =
                resolver.prepare(originB, null, false);
        resolver.commit(prepared);

        assertThat(resolver.resolve(originB.credentialId())).isEmpty();
        assertThat(resolver.status(originB).apiKeySource()).isEqualTo("none");

        // Supplying an explicit key for origin B works and is bound to origin B.
        String newKey = "sk-test-new-origin-not-real-0007";
        resolver.bind(originB, newKey, false);
        assertThat(resolver.resolve(originB.credentialId())).contains(newKey);

        // Switching back to origin A without a key must not resurrect origin A's old credential.
        DemoCredentialResolver.RouteScopedCredentials backToA =
                resolver.prepare(originA, null, false);
        resolver.commit(backToA);
        assertThat(resolver.resolve(originA.credentialId())).isEmpty();
    }

    /**
     * Verifies that environment-variable fallback never leaks a vendor secret (for example
     * OPENAI_API_KEY) to an arbitrary custom OpenAI-compatible gateway origin.
     */
    @Test
    void envFallbackRefusesToLeakSecretsToArbitraryCustomEndpoints() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("OPENAI_API_KEY", OPENAI_KEY);
        environment.setProperty("DEEPSEEK_API_KEY", "sk-test-deepseek-not-real-0008");
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        // Arbitrary custom gateway: no env secret may be sent.
        RuntimeConfig customGateway = route(
                RuntimeConfig.LIVE_MODE,
                "openai",
                "openai-completions",
                "gpt-4.1-mini",
                "https://evil-gateway.example.com/v1/chat/completions",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "OPENAI_API_KEY");
        resolver.useRoute(customGateway);
        assertThat(resolver.resolve(customGateway.credentialId())).isEmpty();
        assertThat(resolver.status(customGateway).hasApiKey()).isFalse();

        // Trusted canonical OpenAI origin: env fallback is allowed.
        RuntimeConfig officialOpenAi = route(
                RuntimeConfig.LIVE_MODE,
                "openai",
                "openai-completions",
                "gpt-4.1-mini",
                "https://api.openai.com/v1/chat/completions",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "OPENAI_API_KEY");
        resolver.useRoute(officialOpenAi);
        assertThat(resolver.resolve(officialOpenAi.credentialId())).contains(OPENAI_KEY);

        // Trusted canonical DeepSeek origin: DeepSeek key is allowed, OpenAI key is not leaked.
        RuntimeConfig officialDeepSeek = route(
                RuntimeConfig.LIVE_MODE,
                "deepseek",
                "openai-completions",
                "deepseek-chat",
                "https://api.deepseek.com/chat/completions",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "DEEPSEEK_API_KEY");
        resolver.useRoute(officialDeepSeek);
        assertThat(resolver.resolve(officialDeepSeek.credentialId()))
                .contains("sk-test-deepseek-not-real-0008");

        // A custom DeepSeek-compatible gateway on a non-canonical host gets nothing.
        RuntimeConfig customDeepSeekGateway = route(
                RuntimeConfig.LIVE_MODE,
                "deepseek",
                "openai-completions",
                "deepseek-chat",
                "https://my-proxy.example.com/chat/completions",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "DEEPSEEK_API_KEY");
        resolver.useRoute(customDeepSeekGateway);
        assertThat(resolver.resolve(customDeepSeekGateway.credentialId())).isEmpty();
    }

    /**
     * P1-02A: Same origin + different API (openai-completions -> openai-responses) drops the
     * previous manual key because the CredentialScope changed.
     */
    @Test
    void sameOriginDifferentApiDropsPreviousManualKey() {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig completions = route(
                RuntimeConfig.LIVE_MODE, "openai", "openai-completions", "gpt-4.1-mini",
                "https://api.openai.com/v1/chat/completions",
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "OPENAI_API_KEY");
        RuntimeConfig responses = route(
                RuntimeConfig.LIVE_MODE, "openai", "openai-responses", "gpt-4.1-mini",
                "https://api.openai.com/v1/responses",
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "OPENAI_API_KEY");

        resolver.bind(completions, MANUAL_KEY, false);
        assertThat(resolver.resolve(completions.credentialId())).contains(MANUAL_KEY);

        // Switch API on the same origin without a new key: the old manual key must be dropped.
        DemoCredentialResolver.RouteScopedCredentials prepared =
                resolver.prepare(responses, null, false);
        resolver.commit(prepared);
        assertThat(prepared.status().apiKeySource()).isNotEqualTo("manual");
        assertThat(resolver.resolve(responses.credentialId())).isEmpty();
    }

    /**
     * P1-02A: Same origin + different provider drops the previous manual key because the
     * CredentialScope changed.
     */
    @Test
    void sameOriginDifferentProviderDropsPreviousManualKey() {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig openai = route(
                RuntimeConfig.LIVE_MODE, "openai", "openai-completions", "gpt-4.1-mini",
                "https://api.openai.com/v1/chat/completions",
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "OPENAI_API_KEY");
        RuntimeConfig customProvider = route(
                RuntimeConfig.LIVE_MODE, "my-custom-provider", "openai-completions", "gpt-4.1-mini",
                "https://api.openai.com/v1/chat/completions",
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "OPENAI_API_KEY");

        resolver.bind(openai, MANUAL_KEY, false);
        assertThat(resolver.resolve(openai.credentialId())).contains(MANUAL_KEY);

        DemoCredentialResolver.RouteScopedCredentials prepared =
                resolver.prepare(customProvider, null, false);
        resolver.commit(prepared);
        assertThat(prepared.status().apiKeySource()).isNotEqualTo("manual");
    }

    /**
     * P1-02B: Arbitrary loopback port (http://127.0.0.1:9999/v1) NEVER receives env fallback OR
     * local Pi credentials.
     */
    @Test
    void arbitraryLoopbackPortNeverReceivesEnvOrLocalPiCredentials() throws IOException {
        writeModelsJson(LOCAL_ENDPOINT);
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("OPENAI_API_KEY", OPENAI_KEY);
        environment.setProperty("MAGPIE_API_KEY", MAGPIE_KEY);
        environment.setProperty("JA_LLM_API_KEY", UNIVERSAL_KEY);
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig arbitraryPort = config("http://127.0.0.1:9999/v1");
        resolver.useRoute(arbitraryPort);

        assertThat(resolver.resolve(arbitraryPort.credentialId())).isEmpty();
        assertThat(resolver.status(arbitraryPort).hasApiKey()).isFalse();
        assertThat(resolver.status(arbitraryPort).apiKeySource()).isEqualTo("none");
    }

    /**
     * P1-02B: Arbitrary port on the OpenAI host (https://api.openai.com:8443/v1) NEVER receives
     * env fallback credentials.
     */
    @Test
    void arbitraryPortOnOpenAiHostNeverReceivesEnvCredentials() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("OPENAI_API_KEY", OPENAI_KEY);
        environment.setProperty("JA_LLM_API_KEY", UNIVERSAL_KEY);
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig arbitraryPort = route(
                RuntimeConfig.LIVE_MODE, "openai", "openai-completions", "gpt-4.1-mini",
                "https://api.openai.com:8443/v1/chat/completions",
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "OPENAI_API_KEY");
        resolver.useRoute(arbitraryPort);

        assertThat(resolver.resolve(arbitraryPort.credentialId())).isEmpty();
        assertThat(resolver.status(arbitraryPort).hasApiKey()).isFalse();
    }

    /**
     * Fix #6: {@code credentialId} case is preserved exactly in {@link CredentialScope}; a
     * manual secret stored under {@code MAGPIE_API_KEY} must NOT match a route whose
     * credential id differs only by case (for example {@code magpie_api_key}).
     */
    @Test
    void credentialIdCaseIsPreservedAndMismatchedCaseFailsMatch() {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig upperRoute = route(
                RuntimeConfig.LIVE_MODE, "magpie", "openai-completions",
                RuntimeConfig.DEFAULT_MAGPIE_MODEL, LOCAL_ENDPOINT,
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "MAGPIE_API_KEY");
        resolver.bind(upperRoute, MANUAL_KEY, false);
        assertThat(resolver.resolve("MAGPIE_API_KEY")).contains(MANUAL_KEY);

        // Same route but credential id in a different case: the manual secret must NOT match.
        RuntimeConfig lowerRoute = route(
                RuntimeConfig.LIVE_MODE, "magpie", "openai-completions",
                RuntimeConfig.DEFAULT_MAGPIE_MODEL, LOCAL_ENDPOINT,
                ThinkingLevel.HIGH, RuntimeConfig.DEFAULT_PROMPT, ToolExecutionMode.PARALLEL,
                12, "magpie_api_key");
        resolver.useRoute(lowerRoute);
        assertThat(resolver.resolve("magpie_api_key")).isEmpty();
        assertThat(resolver.status(lowerRoute).apiKeySource()).isNotEqualTo("manual");

        // CredentialScope itself preserves case.
        CredentialScope upper = CredentialScope.of(upperRoute, "http://127.0.0.1:3425");
        CredentialScope lower = CredentialScope.of(lowerRoute, "http://127.0.0.1:3425");
        assertThat(upper.credentialId()).isEqualTo("MAGPIE_API_KEY");
        assertThat(lower.credentialId()).isEqualTo("magpie_api_key");
        assertThat(upper.matches(lower)).isFalse();
    }

    /**
     * Fix #6: {@code http://localhost:3425/v1} does NOT equal the configured
     * {@code http://127.0.0.1:3425/v1}. There is no implicit hostname alias, so the localhost
     * route receives zero env fallback and zero local Pi fallback.
     */
    @Test
    void localhostOriginDoesNotMatchConfiguredLoopbackOrigin() throws IOException {
        writeModelsJson(LOCAL_ENDPOINT);
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("OPENAI_API_KEY", OPENAI_KEY);
        environment.setProperty("MAGPIE_API_KEY", MAGPIE_KEY);
        environment.setProperty("JA_LLM_API_KEY", UNIVERSAL_KEY);
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig localhostRoute = config("http://localhost:3425/v1");
        resolver.useRoute(localhostRoute);

        assertThat(resolver.resolve(localhostRoute.credentialId())).isEmpty();
        assertThat(resolver.status(localhostRoute).hasApiKey()).isFalse();
        assertThat(resolver.status(localhostRoute).apiKeySource()).isEqualTo("none");

        // The exact configured origin still works.
        RuntimeConfig exactRoute = config(LOCAL_ENDPOINT);
        resolver.useRoute(exactRoute);
        assertThat(resolver.resolve(exactRoute.credentialId())).isNotEmpty();
    }

    /**
     * Fix #6: a local Pi {@code baseUrl} whose normalized origin differs from the requested
     * route's origin is rejected — the Pi credential must only be used when the Pi provider
     * entry's origin exactly equals the requested route origin.
     */
    @Test
    void localPiBaseUrlWithDifferentOriginThanRouteIsRejected() throws IOException {
        // Pi config points at a DIFFERENT origin than the route the caller requested.
        writeModelsJson("http://127.0.0.1:9999/v1");
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig route = config(LOCAL_ENDPOINT);
        resolver.useRoute(route);

        assertThat(resolver.resolve(route.credentialId())).isEmpty();
        assertThat(resolver.status(route).hasApiKey()).isFalse();
        assertThat(resolver.status(route).apiKeySource()).isEqualTo("none");
    }

    /**
     * Fix #6: an apiKey without a usable provider baseUrl must never leak through local Pi
     * fallback, even when the requested route itself has a trusted local origin.
     */
    @Test
    void localPiFallbackRejectsMissingOrBlankBaseUrl() throws IOException {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);
        RuntimeConfig route = config(LOCAL_ENDPOINT);
        resolver.useRoute(route);

        writeModelsJsonDocument("{\"providers\":{\"magpie\":{\"apiKey\":\""
                + LOCAL_KEY + "\"}}}");
        assertThat(resolver.resolve(route.credentialId())).isEmpty();
        assertThat(resolver.status(route).hasApiKey()).isFalse();

        writeModelsJson("   ");
        assertThat(resolver.resolve(route.credentialId())).isEmpty();
        assertThat(resolver.status(route).apiKeySource()).isEqualTo("none");
    }

    /**
     * Fix #6: supplying a manual key under a {@code credentialId} that does not match the
     * target route scope's credential id is rejected instead of silently binding under the
     * wrong id.
     */
    @Test
    void explicitCredentialIdMismatchWithRouteScopeIsRejected() {
        MockEnvironment environment = new MockEnvironment();
        DemoCredentialResolver resolver = new DemoCredentialResolver(new DemoProperties(), environment);

        RuntimeConfig route = config(LOCAL_ENDPOINT);
        resolver.useRoute(route);

        // route.credentialId() is "MAGPIE_API_KEY"; supplying a key under a different id must fail.
        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () -> resolver.configure("WRONG_CREDENTIAL_ID", MANUAL_KEY, false))
                .isInstanceOf(IllegalArgumentException.class);
    }

    /** P1-01: Gemini {model}/{modelId} templates keep official origin for GEMINI_API_KEY lookup. */
    @Test
    void geminiTemplateEndpointsPreserveOfficialOriginForEnvCredentials() {
        DemoProperties properties = new DemoProperties();
        properties.setReadLocalPiAuth(false);
        MockEnvironment environment = new MockEnvironment()
                .withProperty("GEMINI_API_KEY", "sk-gemini-env-secret");
        DemoCredentialResolver resolver = new DemoCredentialResolver(properties, environment);

        for (String placeholder : new String[] {"{model}", "{modelId}"}) {
            RuntimeConfig gemini = route(
                    RuntimeConfig.LIVE_MODE,
                    "google",
                    "google-gemini",
                    "gemini-2.5-flash",
                    "https://generativelanguage.googleapis.com/v1beta/models/"
                            + placeholder + ":streamGenerateContent?alt=sse",
                    ThinkingLevel.HIGH,
                    RuntimeConfig.DEFAULT_PROMPT,
                    ToolExecutionMode.PARALLEL,
                    12,
                    "GEMINI_API_KEY");
            ResolvedRoute resolved = RuntimeRouteFactory.resolveRoute(gemini);
            assertEquals("https://generativelanguage.googleapis.com:443",
                    DemoCredentialResolver.normalizedOrigin(resolved));
            DemoCredentialResolver.RouteScopedCredentials scoped =
                    resolver.prepare(resolved, null, false);
            assertEquals("sk-gemini-env-secret", scoped.resolve("GEMINI_API_KEY").orElse(null));
            assertEquals(true, scoped.status().hasApiKey());
            assertEquals("env", scoped.status().apiKeySource());
        }
    }

    /** Entering ANONYMOUS or demo mode clears manual secrets and rejects newly supplied apiKey. */
    @Test
    void enteringAnonymousOrDemoClearsManualSecretAndRejectsApiKey() {
        DemoProperties properties = new DemoProperties();
        properties.setReadLocalPiAuth(false);
        DemoCredentialResolver resolver = new DemoCredentialResolver(properties, new MockEnvironment());
        RuntimeConfig liveRoute = route(
                RuntimeConfig.LIVE_MODE,
                "openai",
                "openai-completions",
                "gpt-4.1-mini",
                "https://api.openai.com/v1",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "OPENAI_API_KEY");
        resolver.bind(liveRoute, MANUAL_KEY, false);
        assertEquals(true, resolver.status(liveRoute).hasApiKey());

        RuntimeConfig anonymous = route(
                RuntimeConfig.LIVE_MODE,
                "ollama",
                "openai-completions",
                "llama3.2",
                "http://127.0.0.1:11434/v1",
                ThinkingLevel.OFF,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                io.github.kongweiguang.ja.ai.model.ModelRef.ANONYMOUS_CREDENTIAL_ID);
        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () -> resolver.prepare(anonymous, MANUAL_KEY, false))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("ANONYMOUS");
        DemoCredentialResolver.RouteScopedCredentials anonSnapshot =
                resolver.bind(anonymous, null, false);
        assertEquals(false, anonSnapshot.status().hasApiKey());
        assertEquals("none", anonSnapshot.status().apiKeySource());

        // Switching back to the original live route must NOT resurrect the cleared manual secret.
        assertEquals(false, resolver.status(liveRoute).hasApiKey());

        // Same guarantee when entering demo mode.
        resolver.bind(liveRoute, MANUAL_KEY, false);
        assertEquals(true, resolver.status(liveRoute).hasApiKey());
        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () -> resolver.prepare(RuntimeConfig.demo(), MANUAL_KEY, false))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("demo");
        resolver.bind(RuntimeConfig.demo(), null, false);
        assertEquals(false, resolver.status(liveRoute).hasApiKey());
    }

    /** P2-7: useRoute clears incompatible manual secrets across demo, anonymous, and scope switches. */
    @Test
    void useRouteClearsIncompatibleManualSecretAndPreservesSameScopeSecret() {
        DemoProperties properties = new DemoProperties();
        properties.setReadLocalPiAuth(false);
        DemoCredentialResolver resolver = new DemoCredentialResolver(properties, new MockEnvironment());
        RuntimeConfig routeA = route(
                RuntimeConfig.LIVE_MODE,
                "openai",
                "openai-completions",
                "gpt-4.1-mini",
                "https://api.openai.com/v1",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "OPENAI_API_KEY");
        RuntimeConfig sameScopeDifferentModel = route(
                RuntimeConfig.LIVE_MODE,
                "openai",
                "openai-completions",
                "gpt-4.1",
                "https://api.openai.com/v1",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "OPENAI_API_KEY");
        RuntimeConfig differentOrigin = route(
                RuntimeConfig.LIVE_MODE,
                "openai",
                "openai-completions",
                "gpt-4.1-mini",
                "https://gateway.example.org/v1",
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "OPENAI_API_KEY");
        RuntimeConfig anonymous = route(
                RuntimeConfig.LIVE_MODE,
                "ollama",
                "openai-completions",
                "qwen3:8b",
                "http://127.0.0.1:11434/v1",
                ThinkingLevel.OFF,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                io.github.kongweiguang.ja.ai.model.ModelRef.ANONYMOUS_CREDENTIAL_ID);

        // Same scope preserves the manual key.
        resolver.bind(routeA, MANUAL_KEY, false);
        resolver.useRoute(sameScopeDifferentModel);
        assertThat(resolver.resolve(routeA.credentialId())).contains(MANUAL_KEY);

        // Switching to demo via useRoute clears the manual key permanently.
        resolver.useRoute(RuntimeConfig.demo());
        resolver.useRoute(routeA);
        assertThat(resolver.resolve(routeA.credentialId())).isEmpty();
        assertThat(resolver.status(routeA).hasApiKey()).isFalse();

        // Switching to ANONYMOUS via useRoute clears the manual key permanently.
        resolver.bind(routeA, MANUAL_KEY, false);
        resolver.useRoute(anonymous);
        resolver.useRoute(routeA);
        assertThat(resolver.resolve(routeA.credentialId())).isEmpty();
        assertThat(resolver.status(routeA).hasApiKey()).isFalse();

        // Switching to a different scope origin via useRoute clears the manual key permanently.
        resolver.bind(routeA, MANUAL_KEY, false);
        resolver.useRoute(differentOrigin);
        resolver.useRoute(routeA);
        assertThat(resolver.resolve(routeA.credentialId())).isEmpty();
        assertThat(resolver.status(routeA).hasApiKey()).isFalse();
    }

    /** Writes only a fictitious credential fixture beneath the isolated temporary home. */
    private void writeModelsJson(String baseUrl) throws IOException {
        writeModelsJsonDocument("{\"providers\":{\"magpie\":{\"baseUrl\":\"" + baseUrl
                + "\",\"apiKey\":\"" + LOCAL_KEY + "\"}}}");
    }

    /** Writes a raw fictitious Pi document for malformed or incomplete provider fixtures. */
    private void writeModelsJsonDocument(String json) throws IOException {
        Path directory = temporaryHome.resolve(".pi").resolve("agent");
        Files.createDirectories(directory);
        Files.writeString(directory.resolve("models.json"), json);
    }

    /** Creates a live Magpie route without any credential material in the value object. */
    private static RuntimeConfig config(String endpoint) {
        return route(
                RuntimeConfig.LIVE_MODE,
                "magpie",
                "openai-completions",
                RuntimeConfig.DEFAULT_MAGPIE_MODEL,
                endpoint,
                ThinkingLevel.HIGH,
                RuntimeConfig.DEFAULT_PROMPT,
                ToolExecutionMode.PARALLEL,
                12,
                "MAGPIE_API_KEY");
    }

    /** Test helper delegating to the canonical {@link RuntimeConfig} constructor with default compaction settings. */
    private static RuntimeConfig route(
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
        return new RuntimeConfig(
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
