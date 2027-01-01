/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import jakarta.annotation.PostConstruct;
import java.time.Duration;
import java.util.Arrays;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.core.env.Environment;

/**
 * Externalized configuration for the LiveKit digital-human voice mode under
 * {@code ja.demo.voice.*}.
 *
 * <p>Keeps LiveKit signaling, speech service endpoints, and turn-pipeline timeouts decoupled from
 * the text-chat runtime configuration while redacting credentials in {@link #toString()}.
 *
 * @author kongweiguang
 */
@ConfigurationProperties(prefix = "ja.demo.voice")
public class VoiceProperties {
    private boolean enabled = true;
    private LiveKit livekit = new LiveKit();
    private Speech speech = new Speech();
    private Pipeline pipeline = new Pipeline();
    private Environment environment;

    @Autowired(required = false)
    public void setEnvironment(Environment environment) {
        this.environment = environment;
    }

    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
    }

    public LiveKit getLivekit() {
        return livekit;
    }

    public void setLivekit(LiveKit livekit) {
        this.livekit = livekit == null ? new LiveKit() : livekit;
    }

    public Speech getSpeech() {
        return speech;
    }

    public void setSpeech(Speech speech) {
        this.speech = speech == null ? new Speech() : speech;
    }

    public Pipeline getPipeline() {
        return pipeline;
    }

    public void setPipeline(Pipeline pipeline) {
        this.pipeline = pipeline == null ? new Pipeline() : pipeline;
    }

    /**
     * Validates positive durations, concurrency bounds, and required LiveKit/Speech settings on
     * startup so misconfigured deployments fail fast instead of failing per voice session.
     */
    @PostConstruct
    public void validate() {
        requirePositiveDuration(livekit.getTokenTtl(), "ja.demo.voice.livekit.token-ttl");
        if (livekit.getTokenTtl().getSeconds() <= 0L) {
            throw new IllegalArgumentException(
                    "ja.demo.voice.livekit.token-ttl must be at least 1 second");
        }
        requirePositiveDuration(pipeline.getJoinTimeout(), "ja.demo.voice.pipeline.join-timeout");
        requirePositiveDuration(
                pipeline.getSessionCloseTimeout(), "ja.demo.voice.pipeline.session-close-timeout");
        if (pipeline.getMaxConcurrentSessions() < 1) {
            throw new IllegalArgumentException(
                    "ja.demo.voice.pipeline.max-concurrent-sessions must be >= 1");
        }
        if (enabled) {
            requireNonBlank(livekit.getUrl(), "ja.demo.voice.livekit.url");
            requireNonBlank(livekit.getApiKey(), "ja.demo.voice.livekit.api-key");
            requireNonBlank(livekit.getApiSecret(), "ja.demo.voice.livekit.api-secret");
            if (isProdProfile()
                    && ("devkey".equals(livekit.getApiKey()) || "secret".equals(livekit.getApiSecret()))) {
                throw new IllegalArgumentException(
                        "Default LiveKit dev credentials (devkey/secret) are forbidden in prod profile");
            }
            requireNonBlank(speech.getBaseUrl(), "ja.demo.voice.speech.base-url");
            requireNonBlank(speech.getSttModel(), "ja.demo.voice.speech.stt-model");
            requireNonBlank(speech.getTtsModel(), "ja.demo.voice.speech.tts-model");
        }
    }

    private boolean isProdProfile() {
        return environment != null
                && Arrays.stream(environment.getActiveProfiles())
                        .anyMatch("prod"::equalsIgnoreCase);
    }

    /** Returns the LiveKit URL advertised to browsers, falling back to the internal signaling URL. */
    public String resolvedPublicLiveKitUrl() {
        String pub = livekit.getPublicUrl();
        if (pub != null && !pub.isBlank()) {
            return pub.strip();
        }
        String internal = livekit.getUrl();
        return internal == null ? "" : internal.strip();
    }

    /** Returns a redacted summary that never exposes LiveKit or Speech secrets in logs. */
    @Override
    public String toString() {
        return "VoiceProperties(enabled=" + enabled
                + ", livekitUrl=" + livekit.getUrl()
                + ", speechBaseUrl=" + speech.getBaseUrl()
                + ", eotEnabled=" + pipeline.isEotEnabled()
                + ", maxConcurrentSessions=" + pipeline.getMaxConcurrentSessions() + ")";
    }

    /** LiveKit signaling server, credentials, and room naming settings. */
    public static class LiveKit {
        private String url = "ws://localhost:7880";
        private String publicUrl = "";
        private String apiKey = "devkey";
        private String apiSecret = "secret";
        private String roomPrefix = "ja-voice";
        private String agentIdentity = "ja-voice-agent";
        private Duration tokenTtl = Duration.ofMinutes(15);

        public String getUrl() {
            return url;
        }

        public void setUrl(String url) {
            this.url = url;
        }

        public String getPublicUrl() {
            return publicUrl;
        }

        public void setPublicUrl(String publicUrl) {
            this.publicUrl = publicUrl;
        }

        public String getApiKey() {
            return apiKey;
        }

        public void setApiKey(String apiKey) {
            this.apiKey = apiKey;
        }

        public String getApiSecret() {
            return apiSecret;
        }

        public void setApiSecret(String apiSecret) {
            this.apiSecret = apiSecret;
        }

        public String getRoomPrefix() {
            return roomPrefix;
        }

        public void setRoomPrefix(String roomPrefix) {
            this.roomPrefix = roomPrefix;
        }

        public String getAgentIdentity() {
            return agentIdentity;
        }

        public void setAgentIdentity(String agentIdentity) {
            this.agentIdentity = agentIdentity;
        }

        public Duration getTokenTtl() {
            return tokenTtl;
        }

        public void setTokenTtl(Duration tokenTtl) {
            this.tokenTtl = tokenTtl == null ? Duration.ofMinutes(15) : tokenTtl;
        }

        /** Reports whether signaling URL and API key/secret pair are populated. */
        public boolean isConfigured() {
            return isNonBlank(url) && isNonBlank(apiKey) && isNonBlank(apiSecret);
        }
    }

    /** OpenAI-compatible local speech service settings (Paraformer ASR + CosyVoice3 TTS). */
    public static class Speech {
        private String baseUrl = "http://127.0.0.1:8001/v1";
        private String apiKey = "not-required";
        private String sttModel = "paraformer-streaming";
        private String ttsModel = "cosyvoice3-0.5b";
        private String ttsVoice = "default";
        private String language = "zh";

        public String getBaseUrl() {
            return baseUrl;
        }

        public void setBaseUrl(String baseUrl) {
            this.baseUrl = baseUrl;
        }

        public String getApiKey() {
            return apiKey;
        }

        public void setApiKey(String apiKey) {
            this.apiKey = apiKey;
        }

        public String getSttModel() {
            return sttModel;
        }

        public void setSttModel(String sttModel) {
            this.sttModel = sttModel;
        }

        public String getTtsModel() {
            return ttsModel;
        }

        public void setTtsModel(String ttsModel) {
            this.ttsModel = ttsModel;
        }

        public String getTtsVoice() {
            return ttsVoice;
        }

        public void setTtsVoice(String ttsVoice) {
            this.ttsVoice = ttsVoice;
        }

        public String getLanguage() {
            return language;
        }

        public void setLanguage(String language) {
            this.language = language;
        }

        /** Reports whether the STT endpoint and model identifier are configured. */
        public boolean isSttConfigured() {
            return isNonBlank(baseUrl) && isNonBlank(sttModel);
        }

        /** Reports whether the TTS endpoint and model identifier are configured. */
        public boolean isTtsConfigured() {
            return isNonBlank(baseUrl) && isNonBlank(ttsModel);
        }
    }

    /** Turn-detection, greeting, concurrency, and resource-reclamation limits. */
    public static class Pipeline {
        private boolean eotEnabled = true;
        private String smartTurnModelDir = "";
        private String greeting = "你好，我是 Ja 语音助手，已经准备好了，请问有什么可以帮你的？";
        private Duration joinTimeout = Duration.ofSeconds(45);
        private int maxConcurrentSessions = 4;
        private Duration sessionCloseTimeout = Duration.ofSeconds(5);

        public boolean isEotEnabled() {
            return eotEnabled;
        }

        public void setEotEnabled(boolean eotEnabled) {
            this.eotEnabled = eotEnabled;
        }

        public String getSmartTurnModelDir() {
            return smartTurnModelDir;
        }

        public void setSmartTurnModelDir(String smartTurnModelDir) {
            this.smartTurnModelDir = smartTurnModelDir;
        }

        public String getGreeting() {
            return greeting;
        }

        public void setGreeting(String greeting) {
            this.greeting = greeting;
        }

        public Duration getJoinTimeout() {
            return joinTimeout;
        }

        public void setJoinTimeout(Duration joinTimeout) {
            this.joinTimeout = joinTimeout == null ? Duration.ofSeconds(45) : joinTimeout;
        }

        public int getMaxConcurrentSessions() {
            return maxConcurrentSessions;
        }

        public void setMaxConcurrentSessions(int maxConcurrentSessions) {
            this.maxConcurrentSessions = maxConcurrentSessions;
        }

        public Duration getSessionCloseTimeout() {
            return sessionCloseTimeout;
        }

        public void setSessionCloseTimeout(Duration sessionCloseTimeout) {
            this.sessionCloseTimeout = sessionCloseTimeout == null
                    ? Duration.ofSeconds(5)
                    : sessionCloseTimeout;
        }
    }

    private static boolean isNonBlank(String value) {
        return value != null && !value.isBlank();
    }

    private static void requireNonBlank(String value, String propertyName) {
        if (!isNonBlank(value)) {
            throw new IllegalArgumentException(propertyName + " must not be blank when voice is enabled");
        }
    }

    private static void requirePositiveDuration(Duration duration, String propertyName) {
        if (duration == null || duration.isNegative() || duration.isZero()) {
            throw new IllegalArgumentException(propertyName + " must be positive");
        }
    }
}
