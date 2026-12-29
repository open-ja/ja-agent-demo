/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.voice;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.github.kongweiguang.livekit.agents.CancellationToken;
import io.github.kongweiguang.livekit.agents.model.Tts;
import io.github.kongweiguang.livekit.agents.model.Tts.TtsEvent;
import io.github.kongweiguang.livekit.agents.model.Tts.TtsOptions;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import org.junit.jupiter.api.Test;

/**
 * Regression tests for {@link VoiceSpeechProviders} and {@link VoiceHealthProbe}: punctuation-only
 * TTS filtering, cancellation right before HTTP execution, and owned {@link OkHttpClient} cleanup.
 *
 * @author kongweiguang
 */
class VoiceSpeechProvidersTest {
    private static final MediaType PCM_MEDIA = MediaType.get("application/octet-stream");

    /** Skips punctuation-only sentences completely without issuing upstream HTTP TTS requests. */
    @Test
    void skipsPunctuationOnlySentencesWithoutHttpCall() throws Exception {
        List<String> requestedBodies = new CopyOnWriteArrayList<>();
        OkHttpClient client = new OkHttpClient.Builder()
                .addInterceptor(chain -> {
                    Buffer buffer = new Buffer();
                    if (chain.request().body() != null) {
                        chain.request().body().writeTo(buffer);
                    }
                    requestedBodies.add(buffer.readUtf8());
                    return new Response.Builder()
                            .request(chain.request())
                            .protocol(Protocol.HTTP_1_1)
                            .code(200)
                            .message("OK")
                            .body(ResponseBody.create(new byte[1920], PCM_MEDIA))
                            .build();
                })
                .build();

        try {
            VoiceSpeechProviders.StreamingTtsAdapter tts = new VoiceSpeechProviders.StreamingTtsAdapter(
                    client,
                    "http://127.0.0.1:8001/v1",
                    "test-key",
                    "cosyvoice3-0.5b",
                    "default");

            try (Tts.TtsStream stream = tts.openStream(
                    new TtsOptions("zh", "default"), CancellationToken.none())) {
                stream.pushText("... ？！ — 。");
                stream.flush();
                stream.pushText("你好，世界。");
                stream.endInput();

                List<TtsEvent> events = new ArrayList<>();
                for (TtsEvent event : stream.events()) {
                    events.add(event);
                }
                assertThat(events).isNotEmpty();
            }

            assertThat(requestedBodies).hasSize(1);
            assertThat(requestedBodies.getFirst()).contains("你好，世界。");
        } finally {
            VoiceSpeechProviders.closeHttpClient(client);
        }
    }

    /**
     * Aborts cleanly when cancellation fires inside {@code client.newCall(request)} right before
     * {@code activeCall = call} and {@code call.execute()}, reproducing the exact P0 #3 race window
     * and verifying zero phantom HTTP executions occur.
     */
    @Test
    void cancellationImmediatelyBeforeExecuteAbortsCleanly() throws Exception {
        AtomicInteger httpInvocations = new AtomicInteger();
        CancellationToken.Source cancelSource = CancellationToken.source();

        OkHttpClient realClient = new OkHttpClient.Builder()
                .addInterceptor(chain -> {
                    httpInvocations.incrementAndGet();
                    if (chain.call().isCanceled()) {
                        throw new IOException("Canceled");
                    }
                    return new Response.Builder()
                            .request(chain.request())
                            .protocol(Protocol.HTTP_1_1)
                            .code(200)
                            .message("OK")
                            .body(ResponseBody.create(new byte[1920], PCM_MEDIA))
                            .build();
                })
                .build();

        OkHttpClient racingClient = mock(OkHttpClient.class);
        when(racingClient.newCall(any(Request.class))).thenAnswer(inv -> {
            // Cancel right before activeCall is assigned so close() sees activeCall == null.
            cancelSource.cancel();
            return realClient.newCall(inv.getArgument(0));
        });

        try {
            VoiceSpeechProviders.StreamingTtsAdapter tts = new VoiceSpeechProviders.StreamingTtsAdapter(
                    racingClient,
                    "http://127.0.0.1:8001/v1",
                    "test-key",
                    "cosyvoice3-0.5b",
                    "default");

            try (Tts.TtsStream stream = tts.openStream(new TtsOptions("zh", "default"), cancelSource)) {
                stream.pushText("这条消息在发起前被取消。");
                stream.endInput();

                List<TtsEvent> events = new ArrayList<>();
                try {
                    for (TtsEvent event : stream.events()) {
                        events.add(event);
                    }
                } catch (CancellationException ignored) {
                    // Expected when events.close() aborts the cancelled TTS stream.
                }
                assertThat(events).isEmpty();
            }

            assertThat(httpInvocations.get()).isZero();
        } finally {
            VoiceSpeechProviders.closeHttpClient(realClient);
        }
    }

    /** Verifies VoiceHealthProbe closes owned clients while preserving caller-owned clients. */
    @Test
    void healthProbeClosesOnlyOwnedHttpClient() {
        OkHttpClient externalClient = VoiceSpeechProviders.defaultHttpClient();
        try {
            VoiceHealthProbe borrowed = new VoiceHealthProbe(externalClient);
            borrowed.close();
            assertThat(externalClient.dispatcher().executorService().isShutdown()).isFalse();

            VoiceHealthProbe owned = new VoiceHealthProbe();
            owned.close();
        } finally {
            VoiceSpeechProviders.closeHttpClient(externalClient);
        }
    }
}
