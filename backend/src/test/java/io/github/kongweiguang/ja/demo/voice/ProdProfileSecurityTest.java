/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

/**
 * Verifies {@code prod} profile guardrails for {@link VoiceProperties} so default dev LiveKit
 * credentials cannot accidentally reach production when voice mode is enabled.
 *
 * @author kongweiguang
 */
class ProdProfileSecurityTest {
    @Test
    void prodProfileRejectsDefaultDevCredentialsWhenVoiceEnabled() {
        VoiceProperties props = configuredVoice("devkey", "secret", true, "prod");

        IllegalArgumentException error = assertThrows(IllegalArgumentException.class, props::validate);
        assertTrue(error.getMessage().contains("devkey/secret"));
    }

    @Test
    void prodProfileRejectsBlankCredentialsWhenVoiceEnabled() {
        VoiceProperties props = configuredVoice("", "", true, "prod");

        assertThrows(IllegalArgumentException.class, props::validate);
    }

    @Test
    void prodProfileAllowsSafeDisabledVoiceDefault() {
        VoiceProperties props = configuredVoice("", "", false, "prod");

        assertDoesNotThrow(props::validate);
    }

    @Test
    void prodProfileAllowsExplicitNonDefaultCredentialsWhenVoiceEnabled() {
        VoiceProperties props = configuredVoice(
                "prod-livekit-key", "prod-livekit-secret-value", true, "prod");

        assertDoesNotThrow(props::validate);
    }

    private static VoiceProperties configuredVoice(
            String apiKey, String apiSecret, boolean enabled, String... profiles) {
        MockEnvironment env = new MockEnvironment();
        env.setActiveProfiles(profiles);
        VoiceProperties props = new VoiceProperties();
        props.setEnvironment(env);
        props.setEnabled(enabled);
        props.getLivekit().setUrl("wss://livekit.example.com");
        props.getLivekit().setApiKey(apiKey);
        props.getLivekit().setApiSecret(apiSecret);
        props.getSpeech().setBaseUrl("https://speech.example.com/v1");
        props.getSpeech().setSttModel("whisper-1");
        props.getSpeech().setTtsModel("tts-1");
        return props;
    }
}
