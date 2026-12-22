/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.session.attachment.AttachmentRef;
import io.github.kongweiguang.ja.agent.session.attachment.StoredAttachment;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoObservabilityService;
import io.github.kongweiguang.ja.demo.application.DemoOperatorContext;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.domain.output.DemoOutputContracts;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.McpCapabilityView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ObservabilitySummary;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.OutputContractView;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.RuntimeDiagnosticsView;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Locale;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * REST adapter for runtime diagnostics, MCP catalog status/refresh, observability metrics,
 * output-contract descriptors, and authorized attachment previews.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoRuntimeV1Controller {
    private static final int MAX_FILENAME_LENGTH = 120;
    private static final int MAX_PREVIEW_CACHE_SECONDS = 300;

    private final DemoRuntimeManager manager;
    private final DemoObservabilityService observability;
    private final DemoOperatorPrincipalResolver principalResolver;

    /** Creates the controller around the runtime coordinator, metrics, and identity resolver. */
    public DemoRuntimeV1Controller(
            DemoRuntimeManager manager,
            DemoObservabilityService observability,
            DemoOperatorPrincipalResolver principalResolver) {
        this.manager = manager;
        this.observability = observability;
        this.principalResolver = principalResolver;
    }

    /** Returns redacted runtime description paired with local validation issues. */
    @GetMapping("/runtime/diagnostics")
    public RuntimeDiagnosticsView diagnostics() {
        return DemoViewMapper.diagnostics(manager.diagnostics());
    }

    /** Returns current MCP server statuses and catalog versions. */
    @GetMapping("/mcp/servers")
    public List<McpCapabilityView> mcpServers() {
        return manager.mcpServerSnapshots().stream().map(DemoViewMapper::mcp).toList();
    }

    /** Atomically refreshes the MCP extension snapshot and returns the target server status. */
    @PostMapping("/mcp/servers/{id}/refresh")
    public McpCapabilityView refreshMcpServer(@PathVariable String id) {
        return DemoViewMapper.mcp(manager.refreshMcpServer(id));
    }

    /** Returns aggregated Micrometer + durable-store observability metrics. */
    @GetMapping("/observability/summary")
    public ObservabilitySummary observabilitySummary() {
        return observability.summary();
    }

    /** Lists built-in structured-output contracts and JSON Schemas. */
    @GetMapping("/output-contracts")
    public List<OutputContractView> outputContracts() {
        return DemoViewMapper.outputContracts(DemoOutputContracts.all());
    }

    /** Serves one stored attachment strictly scoped to the caller's session partition. */
    @GetMapping("/sessions/{sessionId}/attachments/{attachmentId}")
    public ResponseEntity<byte[]> attachment(
            @PathVariable String sessionId,
            @PathVariable String attachmentId,
            HttpServletRequest request) {
        DemoOperatorContext operator = principalResolver.resolve(request);
        StoredAttachment stored = manager.findAttachment(sessionId, attachmentId, operator)
                .orElseThrow(() -> new DemoNotFoundException("Attachment not found: " + attachmentId));
        AttachmentRef reference = stored.reference();
        String fileName = safeFileName(reference.fileName(), reference.mimeType(), reference.attachmentId());
        return ResponseEntity.ok()
                .contentType(MediaType.parseMediaType(reference.mimeType()))
                .header(HttpHeaders.CONTENT_DISPOSITION, "inline; filename=\"" + fileName + "\"")
                .header("X-Content-Type-Options", "nosniff")
                .header(HttpHeaders.CACHE_CONTROL, "private, max-age=" + MAX_PREVIEW_CACHE_SECONDS)
                .body(stored.content());
    }

    private static String safeFileName(String originalName, String mimeType, String attachmentId) {
        String candidate = sanitizeFileName(originalName);
        if (candidate.isBlank()) {
            String base = sanitizeFileName(attachmentId);
            candidate = (base.isBlank() ? "attachment" : base) + "." + extensionFor(mimeType);
        }
        if (candidate.length() > MAX_FILENAME_LENGTH) {
            candidate = candidate.substring(0, MAX_FILENAME_LENGTH);
        }
        if (candidate.isBlank() || ".".equals(candidate) || "..".equals(candidate)) {
            return "attachment." + extensionFor(mimeType);
        }
        return candidate;
    }

    private static String sanitizeFileName(String value) {
        if (value == null || value.isBlank()) {
            return "";
        }
        StringBuilder safe = new StringBuilder(value.length());
        for (int index = 0; index < value.length(); index++) {
            char ch = value.charAt(index);
            boolean allowed = (ch >= 'a' && ch <= 'z')
                    || (ch >= 'A' && ch <= 'Z')
                    || (ch >= '0' && ch <= '9')
                    || ch == '.' || ch == '_' || ch == '-' || ch == ' ';
            safe.append(allowed ? ch : '_');
        }
        return safe.toString().replace("..", "_").trim();
    }

    private static String extensionFor(String mimeType) {
        if (mimeType == null) {
            return "bin";
        }
        return switch (mimeType.toLowerCase(Locale.ROOT)) {
            case "image/png" -> "png";
            case "image/jpeg" -> "jpg";
            case "image/webp" -> "webp";
            case "image/gif" -> "gif";
            case "application/pdf" -> "pdf";
            case "text/plain" -> "txt";
            case "text/markdown" -> "md";
            case "text/csv" -> "csv";
            case "application/json" -> "json";
            default -> "bin";
        };
    }
}
