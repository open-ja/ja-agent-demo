/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.interfaces.web;

import io.github.kongweiguang.ja.agent.tool.ToolExecutionMode;
import io.github.kongweiguang.ja.ai.model.ThinkingLevel;
import io.github.kongweiguang.ja.demo.application.DemoNotFoundException;
import io.github.kongweiguang.ja.demo.application.DemoRuntimeManager;
import io.github.kongweiguang.ja.demo.application.LlmConnectionTester;
import io.github.kongweiguang.ja.demo.application.RuntimeConfigUpdate;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.CapabilitiesResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigTestResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigUpdateRequest;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.ConfigValidateResponse;
import io.github.kongweiguang.ja.demo.interfaces.web.DemoApiModels.SkillDetailResponse;
import io.github.kongweiguang.ja.protocol.ProtocolAdapterRegistry;
import io.github.kongweiguang.ja.skills.SkillDocument;
import jakarta.validation.Valid;
import java.util.Locale;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * REST adapter for redacted runtime configuration, connection probes, capabilities, and lazy skills.
 *
 * @author kongweiguang
 */
@RestController
@RequestMapping("/api/v1")
public class DemoConfigController {
    private final DemoRuntimeManager manager;
    private final LlmConnectionTester connectionTester;
    private final ProtocolAdapterRegistry protocolRegistry;

    /** Creates the controller around the runtime coordinator, connection probe, and protocol registry. */
    @Autowired
    public DemoConfigController(
            DemoRuntimeManager manager,
            LlmConnectionTester connectionTester,
            ObjectProvider<ProtocolAdapterRegistry> protocolRegistryProvider) {
        this.manager = manager;
        this.connectionTester = connectionTester;
        this.protocolRegistry = protocolRegistryProvider == null
                ? null
                : protocolRegistryProvider.getIfAvailable();
    }

    /** Returns redacted runtime settings and active model capabilities from one atomic snapshot. */
    @GetMapping("/config")
    public ConfigResponse config() {
        return toConfigResponse(manager.currentSnapshot());
    }

    /** Applies a validated partial configuration change and hot-swaps the runtime generation. */
    @PutMapping("/config")
    public ConfigResponse updateConfig(@Valid @RequestBody ConfigUpdateRequest request) {
        DemoRuntimeManager.RuntimeSnapshot snapshot =
                manager.updateConfigSnapshot(toConfigUpdate(request));
        return toConfigResponse(snapshot);
    }

    /** Previews and validates a route change without mutating state or retaining secrets. */
    @PostMapping("/config/validate")
    public ConfigValidateResponse validateConfig(@Valid @RequestBody ConfigUpdateRequest request) {
        DemoRuntimeManager.ConfigPreview preview = manager.validateConfig(toConfigUpdate(request));
        String safeError = preview.error() == null ? null : SafeText.clean(preview.error(), 300);
        return new ConfigValidateResponse(
                preview.valid(),
                preview.resolvedEndpoint(),
                preview.normalizedOrigin(),
                preview.authenticationMode(),
                safeError);
    }

    /** Converts a REST config payload into the application-layer partial update record. */
    private static RuntimeConfigUpdate toConfigUpdate(ConfigUpdateRequest request) {
        return new RuntimeConfigUpdate(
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
                request.authenticationMode(),
                request.autoCompactEnabled(),
                request.contextWindowTokens(),
                request.outputReserveTokens(),
                request.autoCompactThreshold(),
                request.keepRecentTokens(),
                request.keepRecentTurns(),
                request.summaryMode(),
                request.observationPruningEnabled(),
                request.overflowRecoveryEnabled());
    }

    /** Projects one immutable generation snapshot so config, credentials, and capabilities agree. */
    private static ConfigResponse toConfigResponse(DemoRuntimeManager.RuntimeSnapshot snapshot) {
        return DemoViewMapper.config(
                snapshot.config(), snapshot.credentials().status(), snapshot.modelCapabilities());
    }

    /** Runs a minimal connectivity probe against the active provider route. */
    @PostMapping("/config/test")
    public ConfigTestResponse testConfig() {
        LlmConnectionTester.Result result = connectionTester.test();
        return new ConfigTestResponse(
                result.ok(), result.latencyMs(), result.model(), result.reply(), result.error());
    }

    /** Returns the current tool, skill, MCP, output-contract, model, and protocol capability directory. */
    @GetMapping("/capabilities")
    public CapabilitiesResponse capabilities() {
        return DemoViewMapper.capabilities(
                manager.tools(),
                manager.skillCatalog().descriptors(),
                manager.mcpServerSnapshots(),
                manager.currentModelCapabilities(),
                manager.toolSearchEnabled(),
                protocolRegistry);
    }

    /** Loads one complete skill document on demand. */
    @GetMapping("/skills/{name}")
    public SkillDetailResponse skill(@PathVariable String name) {
        SkillDocument document = manager.readSkill(name)
                .orElseThrow(() -> new DemoNotFoundException("Skill not found: " + name));
        return DemoViewMapper.skillDetail(document);
    }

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
