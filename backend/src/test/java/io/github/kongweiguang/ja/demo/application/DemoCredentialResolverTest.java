/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import static org.assertj.core.api.Assertions.assertThat;

import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.domain.tool.ToolExecutionMode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.env.MockEnvironment;

/**
 * Offline security tests for route-bound manual, environment, and local-Pi credential priority.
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

    /** Verifies feature-flag, loopback, provider-baseUrl, and remote-endpoint restrictions. */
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

    /** Writes only a fictitious credential fixture beneath the isolated temporary home. */
    private void writeModelsJson(String baseUrl) throws IOException {
        Path directory = temporaryHome.resolve(".pi").resolve("agent");
        Files.createDirectories(directory);
        String json = "{\"providers\":{\"magpie\":{\"baseUrl\":\"" + baseUrl
                + "\",\"apiKey\":\"" + LOCAL_KEY + "\"}}}";
        Files.writeString(directory.resolve("models.json"), json);
    }

    /** Creates a live Magpie route without any credential material in the value object. */
    private static RuntimeConfig config(String endpoint) {
        return new RuntimeConfig(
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
}
