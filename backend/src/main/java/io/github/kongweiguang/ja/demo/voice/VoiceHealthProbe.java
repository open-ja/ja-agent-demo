/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import io.github.kongweiguang.ja.demo.voice.VoiceApiModels.VoiceStatusIssue;
import java.io.IOException;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * Lightweight, short-timeout diagnostic probe for LiveKit signaling and Speech service readiness.
 *
 * <p>Executes on-demand during {@code GET /api/v1/voice/status} rather than at application startup
 * so offline tests and environments without local voice services start cleanly. Never leaks API
 * secrets or bearer keys into diagnostic messages.
 *
 * @author kongweiguang
 */
public class VoiceHealthProbe implements AutoCloseable {
    private static final Duration DEFAULT_PROBE_TIMEOUT = Duration.ofMillis(1_500);

    private final OkHttpClient probeClient;
    private final boolean ownsClient;

    /** Creates a probe backed by a short-timeout OkHttp client owned by this instance. */
    public VoiceHealthProbe() {
        this(defaultProbeClient(), true);
    }

    /** Creates a probe using a caller-owned OkHttp client (useful for tests). */
    public VoiceHealthProbe(OkHttpClient probeClient) {
        this(probeClient, false);
    }

    private VoiceHealthProbe(OkHttpClient probeClient, boolean ownsClient) {
        this.probeClient = Objects.requireNonNull(probeClient, "probeClient");
        this.ownsClient = ownsClient;
    }

    private static OkHttpClient defaultProbeClient() {
        return new OkHttpClient.Builder()
                .connectTimeout(DEFAULT_PROBE_TIMEOUT)
                .readTimeout(DEFAULT_PROBE_TIMEOUT)
                .writeTimeout(DEFAULT_PROBE_TIMEOUT)
                .callTimeout(Duration.ofSeconds(2))
                .build();
    }

    /** Releases the internal OkHttp dispatcher and connection pool only when owned by this probe. */
    @Override
    public void close() {
        if (ownsClient) {
            VoiceSpeechProviders.closeHttpClient(probeClient);
        }
    }

    /** Aggregated reachability and sanitized actionable diagnostics. */
    public record ProbeResult(
            boolean livekitConfigured,
            boolean livekitReachable,
            boolean speechSttConfigured,
            boolean speechTtsConfigured,
            boolean speechReachable,
            List<VoiceStatusIssue> issues) {
        public ProbeResult {
            issues = issues == null ? List.of() : List.copyOf(issues);
        }
    }

    /** Probes LiveKit and Speech endpoints according to current {@link VoiceProperties}. */
    public ProbeResult probe(VoiceProperties properties) {
        Objects.requireNonNull(properties, "properties");
        List<VoiceStatusIssue> issues = new ArrayList<>();
        boolean livekitConfigured = properties.getLivekit().isConfigured();
        boolean sttConfigured = properties.getSpeech().isSttConfigured();
        boolean ttsConfigured = properties.getSpeech().isTtsConfigured();

        if (!properties.isEnabled()) {
            issues.add(new VoiceStatusIssue(
                    "VOICE_DISABLED",
                    "warning",
                    "数字人语音模式已在服务端配置中关闭",
                    "将 ja.demo.voice.enabled 设为 true 后重启服务即可启用。"));
            return new ProbeResult(
                    livekitConfigured,
                    false,
                    sttConfigured,
                    ttsConfigured,
                    false,
                    issues);
        }

        boolean livekitReachable = false;
        if (!livekitConfigured) {
            issues.add(new VoiceStatusIssue(
                    "LIVEKIT_NOT_CONFIGURED",
                    "error",
                    "LiveKit 信令地址或密钥尚未完整配置",
                    "请检查 ja.demo.voice.livekit.url、api-key 与 api-secret 配置项。"));
        } else {
            String httpUrl = toHttpProbeUrl(properties.getLivekit().getUrl());
            if (httpUrl == null) {
                issues.add(new VoiceStatusIssue(
                        "LIVEKIT_URL_INVALID",
                        "error",
                        "LiveKit 信令地址格式无效",
                        "请使用有效的 ws:// 或 wss:// 地址（例如 ws://127.0.0.1:7880）。"));
            } else {
                livekitReachable = probeHttpReachable(httpUrl, null);
                if (!livekitReachable) {
                    issues.add(new VoiceStatusIssue(
                            "LIVEKIT_UNREACHABLE",
                            "error",
                            "无法连接到 LiveKit 服务（" + properties.resolvedPublicLiveKitUrl() + "）",
                            "请确认本机或目标 LiveKit 服务已启动（如 livekit-server --dev）。"));
                }
            }
        }

        boolean speechReachable = false;
        if (!sttConfigured || !ttsConfigured) {
            issues.add(new VoiceStatusIssue(
                    "SPEECH_NOT_CONFIGURED",
                    "error",
                    "语音识别（STT）或语音合成（TTS）配置不完整",
                    "请检查 ja.demo.voice.speech.base-url、stt-model 与 tts-model 配置项。"));
        } else {
            String modelsUrl;
            try {
                modelsUrl = VoiceSpeechProviders.normalizeBaseUrl(properties.getSpeech().getBaseUrl())
                        + "/models";
            } catch (IllegalArgumentException invalid) {
                modelsUrl = null;
            }
            if (modelsUrl == null) {
                issues.add(new VoiceStatusIssue(
                        "SPEECH_URL_INVALID",
                        "error",
                        "语音服务地址格式无效",
                        "请配置有效的 HTTP/HTTPS 地址（例如 http://127.0.0.1:8001/v1）。"));
            } else {
                speechReachable = probeHttpReachable(modelsUrl, properties.getSpeech().getApiKey());
                if (!speechReachable) {
                    issues.add(new VoiceStatusIssue(
                            "SPEECH_UNREACHABLE",
                            "error",
                            "无法连接到语音服务（" + properties.getSpeech().getBaseUrl() + "）",
                            "请确认本地 Paraformer/CosyVoice3 语音服务已在对应端口运行。"));
                }
            }
        }

        return new ProbeResult(
                livekitConfigured,
                livekitReachable,
                sttConfigured,
                ttsConfigured,
                speechReachable,
                issues);
    }

    /** Converts a {@code ws://}/{@code wss://} LiveKit URL into an HTTP root probe URL. */
    static String toHttpProbeUrl(String livekitUrl) {
        if (livekitUrl == null || livekitUrl.isBlank()) {
            return null;
        }
        String trimmed = livekitUrl.strip();
        String lower = trimmed.toLowerCase(Locale.ROOT);
        String candidate;
        if (lower.startsWith("ws://")) {
            candidate = "http://" + trimmed.substring(5);
        } else if (lower.startsWith("wss://")) {
            candidate = "https://" + trimmed.substring(6);
        } else if (lower.startsWith("http://") || lower.startsWith("https://")) {
            candidate = trimmed;
        } else {
            return null;
        }
        try {
            URI uri = URI.create(candidate);
            if (uri.getHost() == null || uri.getHost().isBlank()) {
                return null;
            }
            return candidate;
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    /** Performs a single short HTTP GET and considers any non-5xx HTTP response reachable. */
    private boolean probeHttpReachable(String url, String optionalBearerKey) {
        Request.Builder request = new Request.Builder().url(url).get();
        if (optionalBearerKey != null && !optionalBearerKey.isBlank()) {
            request.header("Authorization", "Bearer " + optionalBearerKey);
        }
        try (Response response = probeClient.newCall(request.build()).execute()) {
            return response.code() < 500;
        } catch (IOException | RuntimeException error) {
            return false;
        }
    }
}
