/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo;

import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

/**
 * Real random-port SSE consumer for Ja 1.0 dual-cursor {@code /api/v1/sessions/{sid}/runs/{rid}/events}.
 *
 * @author kongweiguang
 */
final class SseObservation {
    private final CountDownLatch toolUpdate = new CountDownLatch(1);
    private final CountDownLatch done = new CountDownLatch(1);
    private final List<String> lines = new CopyOnWriteArrayList<>();
    private final String sessionId;
    private final String runId;
    private volatile Throwable failure;
    private volatile String body = "";

    /** Starts reading the actual SSE response on a virtual thread. */
    SseObservation(int port, String sessionId, String runId) {
        this.sessionId = sessionId;
        this.runId = runId;
        Thread.startVirtualThread(() -> read(port));
    }

    /** Reads frames until the emitter closes and retains their exact wire representation. */
    private void read(int port) {
        try {
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create("http://127.0.0.1:" + port
                            + "/api/v1/sessions/" + sessionId + "/runs/" + runId + "/events"))
                    .header("Accept", "text/event-stream")
                    .timeout(Duration.ofSeconds(45))
                    .GET()
                    .build();
            HttpResponse<Stream<String>> response = HttpClient.newHttpClient()
                    .send(request, HttpResponse.BodyHandlers.ofLines());
            assertThat(response.statusCode()).isEqualTo(200);
            assertThat(response.headers().firstValue("Content-Type").orElse(""))
                    .contains("text/event-stream");
            try (Stream<String> stream = response.body()) {
                stream.forEach(line -> {
                    lines.add(line);
                    if (line.startsWith("event:")) {
                        String name = line.substring("event:".length()).trim();
                        if ("tool.execution_update".equals(name)) {
                            toolUpdate.countDown();
                        }
                    }
                });
            }
            body = String.join("\n", lines);
        } catch (Throwable error) {
            failure = error;
        } finally {
            done.countDown();
        }
    }

    /** Waits until progressive tool output proves that the batch tool is running. */
    void awaitToolUpdate() throws InterruptedException {
        boolean observed = toolUpdate.await(15, TimeUnit.SECONDS);
        assertThat(observed)
                .as("tool.execution_update; failure=%s; events=%s", failure, String.join("\n", lines))
                .isTrue();
    }

    /** Waits for terminal emitter completion and returns every received frame. */
    String await() throws InterruptedException {
        boolean completed = done.await(45, TimeUnit.SECONDS);
        assertThat(completed).as("SSE completion; failure=%s", failure).isTrue();
        if (failure != null) {
            throw new AssertionError("SSE consumption failed", failure);
        }
        return body;
    }

    /** Extracts SSE event names in wire order. */
    static List<String> eventNames(String events) {
        return events.lines()
                .filter(line -> line.startsWith("event:"))
                .map(line -> line.substring("event:".length()).trim())
                .toList();
    }

    /** Extracts SSE dual-cursor {@code id:} tokens in wire order for replay assertions. */
    static List<String> eventIds(String events) {
        return events.lines()
                .filter(line -> line.startsWith("id:"))
                .map(line -> line.substring("id:".length()).trim())
                .filter(id -> !id.isEmpty())
                .toList();
    }
}
