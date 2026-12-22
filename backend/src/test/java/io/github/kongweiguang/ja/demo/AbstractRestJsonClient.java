/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.HashMap;
import java.util.Map;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

/**
 * Shared real-HTTP JSON fixtures for Ja 1.0 integration tests; contains no test methods or mocks.
 *
 * @author kongweiguang
 */
abstract class AbstractRestJsonClient {
    @Autowired
    protected TestRestTemplate rest;

    /** Creates one isolated session through the real REST endpoint. */
    protected final String createSession(String title) {
        Map<String, Object> body = new HashMap<>();
        if (title != null) {
            body.put("title", title);
        }
        return postJson("/api/v1/sessions", body).path("sessionId").asText();
    }

    /** Starts one run with an optional profile override and returns the HTTP 202 handle. */
    protected final JsonNode startRun(
            String sessionId, String text, String profileId, String operationKey) {
        Map<String, Object> body = new HashMap<>();
        body.put("text", text);
        if (profileId != null) {
            body.put("profileId", profileId);
        }
        if (operationKey != null) {
            body.put("operationKey", operationKey);
        }
        JsonNode accepted = postJson("/api/v1/sessions/{sessionId}/runs", body, sessionId);
        assertThat(accepted.path("runId").asText()).isNotBlank();
        return accepted;
    }

    /** Starts one run using the server's default profile. */
    protected final JsonNode startRun(String sessionId, String text, String operationKey) {
        return startRun(sessionId, text, null, operationKey);
    }

    /** Performs a GET and asserts a successful JSON response. */
    protected final JsonNode getJson(String path, Object... variables) {
        ResponseEntity<JsonNode> response = rest.getForEntity(path, JsonNode.class, variables);
        assertThat(response.getStatusCode().is2xxSuccessful())
                .as("GET %s returned %s: %s", path, response.getStatusCode(), response.getBody())
                .isTrue();
        return response.getBody();
    }

    /** Performs a POST and asserts a successful status before returning JSON. */
    protected final JsonNode postJson(String path, Object body, Object... variables) {
        ResponseEntity<JsonNode> response = rest.postForEntity(path, body, JsonNode.class, variables);
        assertThat(response.getStatusCode().is2xxSuccessful())
                .as("POST %s returned %s: %s", path, response.getStatusCode(), response.getBody())
                .isTrue();
        return response.getBody();
    }

    /** Performs a configuration PUT through the real HTTP message converters. */
    protected final JsonNode putJson(String path, Object body) {
        ResponseEntity<JsonNode> response = rest.exchange(
                path, HttpMethod.PUT, new HttpEntity<>(body), JsonNode.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        return response.getBody();
    }
}
