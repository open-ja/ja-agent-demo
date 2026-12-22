/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.ai.domain.model.ThinkingLevel;
import io.github.kongweiguang.ja.agent.domain.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.application.LlmConnectionTester;
import io.github.kongweiguang.ja.demo.application.RuntimeConfigUpdate;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CapabilitiesResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigTestResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigUpdateRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillDetailResponse;
import io.github.kongweiguang.ja.skills.domain.SkillDocument;
import jakarta.validation.Valid;
import java.util.Locale;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * REST adapter for redacted configuration, connection probes, capabilities, and lazy Skills.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoConfigController {
    private final DemoRuntimeManager manager;
    private final LlmConnectionTester connectionTester;

    /** Creates the controller with the application coordinator and real-provider probe. */
    public DemoConfigController(DemoRuntimeManager manager, LlmConnectionTester connectionTester) {
        this.manager = manager;
        this.connectionTester = connectionTester;
    }

    /** Returns the current configuration with only credential status, source, and a fixed mask. */
    @GetMapping("/config")
    public ConfigResponse config() {
        DemoRuntimeManager.RuntimeSnapshot snapshot = manager.currentSnapshot();
        return DemoViewMapper.config(
                snapshot.config(), snapshot.credentials().status(), manager.currentModelCapabilities());
    }

    /** Applies a validated partial configuration change and rebuilds the runtime generation. */
    @PutMapping("/config")
    public ConfigResponse updateConfig(@Valid @RequestBody ConfigUpdateRequest request) {
        if (request == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        RuntimeConfigUpdate update = new RuntimeConfigUpdate(
                request.mode(),
                request.provider(),
                request.api(),
                request.model(),
                request.endpoint(),
                thinkingLevel(request.thinkingLevel()),
                request.systemPrompt(),
                toolExecutionMode(request.toolExecutionMode()),
                request.maxTurns(),
                request.apiKey(),
                request.clearApiKey(),
                request.autoCompactEnabled(),
                request.contextWindowTokens(),
                request.outputReserveTokens(),
                request.autoCompactThreshold(),
                request.keepRecentTokens(),
                request.keepRecentTurns(),
                request.summaryMode(),
                request.observationPruningEnabled(),
                request.overflowRecoveryEnabled());
        manager.updateConfig(update);
        return config();
    }

    /** Runs a short probe against the current real provider, or returns demo readiness offline. */
    @PostMapping("/config/test")
    public ConfigTestResponse testConfig() {
        LlmConnectionTester.Result result = connectionTester.test();
        return new ConfigTestResponse(
                result.ok(), result.latencyMs(), result.model(), result.reply(), result.error());
    }

    /** Returns the current tool, Skill, and optional MCP directory. */
    @GetMapping("/capabilities")
    public CapabilitiesResponse capabilities() {
        return DemoViewMapper.capabilities(
                manager.tools(),
                manager.skillCatalog().descriptors(),
                manager.mcpStatuses(),
                manager.currentModelCapabilities());
    }

    /** Loads one complete Skill body on demand, returning 404 for an unknown name. */
    @GetMapping("/skills/{name}")
    public SkillDetailResponse skill(@PathVariable String name) {
        SkillDocument document = manager.readSkill(name)
                .orElseThrow(() -> new DemoNotFoundException("Skill not found: " + name));
        return DemoViewMapper.skillDetail(document);
    }

    /** Parses an optional case-insensitive thinking level at the transport boundary. */
    private static ThinkingLevel thinkingLevel(String value) {
        if (value == null) {
            return null;
        }
        try {
            return ThinkingLevel.valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Invalid thinkingLevel", error);
        }
    }

    /** Parses an optional case-insensitive tool execution mode. */
    private static ToolExecutionMode toolExecutionMode(String value) {
        if (value == null) {
            return null;
        }
        try {
            return ToolExecutionMode.valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Invalid toolExecutionMode", error);
        }
    }
}
