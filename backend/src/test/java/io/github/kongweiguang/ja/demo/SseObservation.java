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
 * Real random-port SSE consumer with deterministic tool-progress and terminal latches.
 *
 * @author kongweiguang
 */
final class SseObservation {
    private final CountDownLatch toolUpdate = new CountDownLatch(1);
    private final CountDownLatch done = new CountDownLatch(1);
    private final List<String> lines = new CopyOnWriteArrayList<>();
    private final String runId;
    private volatile Throwable failure;
    private volatile String body = "";

    /** Starts reading the actual SSE response on a virtual thread. */
    SseObservation(int port, String runId) {
        this.runId = runId;
        Thread.startVirtualThread(() -> read(port));
    }

    /** Reads frames until the emitter closes and retains their exact wire representation. */
    private void read(int port) {
        try {
            HttpRequest request = HttpRequest.newBuilder()
                    .uri(URI.create("http://127.0.0.1:" + port + "/api/v1/runs/" + runId + "/events"))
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
                    if (line.startsWith("event:" )
                            && "tool_update".equals(line.substring("event:".length()).trim())) {
                        toolUpdate.countDown();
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
                .as("tool update; failure=%s; events=%s", failure, String.join("\n", lines))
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

    /** Extracts numeric SSE ids in wire order for replay assertions. */
    static List<Long> eventIds(String events) {
        return events.lines()
                .filter(line -> line.startsWith("id:"))
                .map(line -> Long.parseLong(line.substring("id:".length()).trim()))
                .toList();
    }
}
