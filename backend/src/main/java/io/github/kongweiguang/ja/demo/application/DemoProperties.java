/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Externalized demo-only policies, kept separate from Ja's reusable Starter properties.
 *
 * <p>No credential value is bound here. In particular, local Pi authentication is a tightly
 * constrained runtime fallback rather than a configuration-property API key.
 *
 * @author kongweiguang
 */
@ConfigurationProperties(prefix = "ja.demo")
public class DemoProperties {
    private String mode = RuntimeConfig.LIVE_MODE;
    private boolean readLocalPiAuth = true;
    private Duration connectionTestTimeout = Duration.ofSeconds(20);
    private String operatorId = "demo-operator";
    private boolean trustedProxyMode;
    private String operatorHeader = "X-Ja-Operator";
    private List<String> allowedOrigins = new ArrayList<>(
            List.of("http://localhost:5173", "http://127.0.0.1:5173"));
    private List<McpServerProperties> mcpServers = new ArrayList<>();
    private List<CapabilityOverride> capabilityOverrides = new ArrayList<>();

    /** Returns the requested public runtime mode. */
    public String getMode() {
        return mode;
    }

    /** Sets either {@code live} or {@code demo}; the runtime validates the value. */
    public void setMode(String mode) {
        this.mode = mode;
    }

    /** Returns whether the loopback-only local Pi credential fallback is enabled. */
    public boolean isReadLocalPiAuth() {
        return readLocalPiAuth;
    }

    /** Sets the local Pi fallback flag; production configuration overrides it to false. */
    public void setReadLocalPiAuth(boolean readLocalPiAuth) {
        this.readLocalPiAuth = readLocalPiAuth;
    }

    /** Returns the upper bound for one synchronous connection probe. */
    public Duration getConnectionTestTimeout() {
        return connectionTestTimeout;
    }

    /** Sets a positive connection-probe timeout. */
    public void setConnectionTestTimeout(Duration connectionTestTimeout) {
        this.connectionTestTimeout = connectionTestTimeout;
    }

    /** Returns the explicit identity used only by the isolated single-operator demo boundary. */
    public String getOperatorId() {
        return operatorId;
    }

    /** Sets the single-operator identity without implicitly trusting request headers. */
    public void setOperatorId(String operatorId) {
        this.operatorId = operatorId;
    }

    /** Returns whether an authenticated reverse proxy may supply the operator header. */
    public boolean isTrustedProxyMode() {
        return trustedProxyMode;
    }

    /** Enables header-based identity only when a trusted proxy strips client-supplied copies. */
    public void setTrustedProxyMode(boolean trustedProxyMode) {
        this.trustedProxyMode = trustedProxyMode;
    }

    /** Returns the optional trusted-proxy identity header name. */
    public String getOperatorHeader() {
        return operatorHeader;
    }

    /** Sets the trusted-proxy identity header name; blank disables header resolution. */
    public void setOperatorHeader(String operatorHeader) {
        this.operatorHeader = operatorHeader;
    }

    /** Returns the explicit development origins allowed to call the API. */
    public List<String> getAllowedOrigins() {
        return allowedOrigins;
    }

    /** Replaces the development origin allowlist; an empty list disables CORS mappings. */
    public void setAllowedOrigins(List<String> allowedOrigins) {
        this.allowedOrigins = allowedOrigins == null ? new ArrayList<>() : new ArrayList<>(allowedOrigins);
    }

    /** Returns optional MCP server definitions. */
    public List<McpServerProperties> getMcpServers() {
        return mcpServers;
    }

    /** Sets optional MCP server definitions. */
    public void setMcpServers(List<McpServerProperties> mcpServers) {
        this.mcpServers = mcpServers == null ? new ArrayList<>() : mcpServers;
    }

    /** Returns optional per-route capability overrides keyed by provider and model prefix. */
    public List<CapabilityOverride> getCapabilityOverrides() {
        return capabilityOverrides;
    }

    /** Sets optional per-route capability overrides; null clears all overrides. */
    public void setCapabilityOverrides(List<CapabilityOverride> capabilityOverrides) {
        this.capabilityOverrides = capabilityOverrides == null
                ? new ArrayList<>()
                : new ArrayList<>(capabilityOverrides);
    }

    /**
     * Finds the first capability override matching the exact route scope.
     *
     * <p>Every specified matcher field (provider, api, origin, modelPrefix) must match; unset
     * fields are wildcards. The origin matcher prevents capability bleeding across distinct
     * gateways that share a provider or model name.
     *
     * @param provider normalized lowercase provider, or null to skip provider matching
     * @param api normalized lowercase API protocol, or null to skip API matching
     * @param normalizedOrigin exact normalized origin (scheme://host:port), or null to skip
     * @param model model name for prefix matching
     * @return the first matching override, or null when none matches
     */
    public CapabilityOverride findCapabilityOverride(
            String provider, String api, String normalizedOrigin, String model) {
        if (capabilityOverrides.isEmpty()) {
            return null;
        }
        String normalizedProvider = provider == null ? null : provider.toLowerCase(Locale.ROOT);
        String normalizedApi = api == null ? null : api.toLowerCase(Locale.ROOT);
        String normalizedOriginValue = normalizedOrigin == null
                ? null
                : normalizedOrigin.toLowerCase(Locale.ROOT);
        String normalizedModel = model == null ? "" : model.toLowerCase(Locale.ROOT);
        for (CapabilityOverride override : capabilityOverrides) {
            if (override != null && override.matches(
                    normalizedProvider, normalizedApi, normalizedOriginValue, normalizedModel)) {
                return override;
            }
        }
        return null;
    }

    /**
     * Explicit per-route capability override for custom gateways with known behavior.
     *
     * <p>Overrides are matched by exact route scope: every specified field (provider, api, origin,
     * modelPrefix) must match. Unset boolean fields fall back to conservative defaults rather than
     * silently widening capabilities. The unused {@code streaming} field is intentionally absent;
     * streaming support is a transport property, not a model capability.
     *
     * @author kongweiguang
     */
    public static class CapabilityOverride {
        private String provider;
        private String api;
        private String origin;
        private String modelPrefix;
        private Boolean tools;
        private Boolean structuredOutput;
        private Boolean image;
        private Boolean pdf;
        private Boolean textDocument;
        private Boolean toolChoice;

        /** Returns the provider this override applies to. */
        public String getProvider() {
            return provider;
        }

        /** Sets the provider this override applies to. */
        public void setProvider(String provider) {
            this.provider = provider;
        }

        /** Returns the API protocol this override applies to. */
        public String getApi() {
            return api;
        }

        /** Sets the API protocol this override applies to. */
        public void setApi(String api) {
            this.api = api;
        }

        /** Returns the exact normalized origin this override applies to. */
        public String getOrigin() {
            return origin;
        }

        /** Sets the exact normalized origin this override applies to. */
        public void setOrigin(String origin) {
            this.origin = origin;
        }

        /** Returns the optional model-name prefix this override applies to. */
        public String getModelPrefix() {
            return modelPrefix;
        }

        /** Sets the optional model-name prefix this override applies to. */
        public void setModelPrefix(String modelPrefix) {
            this.modelPrefix = modelPrefix;
        }

        public Boolean getTools() {
            return tools;
        }

        public void setTools(Boolean tools) {
            this.tools = tools;
        }

        public Boolean getStructuredOutput() {
            return structuredOutput;
        }

        public void setStructuredOutput(Boolean structuredOutput) {
            this.structuredOutput = structuredOutput;
        }

        public Boolean getImage() {
            return image;
        }

        public void setImage(Boolean image) {
            this.image = image;
        }

        public Boolean getPdf() {
            return pdf;
        }

        public void setPdf(Boolean pdf) {
            this.pdf = pdf;
        }

        public Boolean getTextDocument() {
            return textDocument;
        }

        public void setTextDocument(Boolean textDocument) {
            this.textDocument = textDocument;
        }

        public Boolean getToolChoice() {
            return toolChoice;
        }

        public void setToolChoice(Boolean toolChoice) {
            this.toolChoice = toolChoice;
        }

        /**
         * Returns whether this override matches every specified route-scope field.
         *
         * <p>Null matcher fields on the override are wildcards; null route values never match a
         * non-null override field.
         */
        boolean matches(String routeProvider, String routeApi, String routeOrigin, String routeModel) {
            if (provider != null && !provider.trim().toLowerCase(Locale.ROOT).equals(routeProvider)) {
                return false;
            }
            if (api != null && !api.trim().toLowerCase(Locale.ROOT).equals(routeApi)) {
                return false;
            }
            if (origin != null && !origin.trim().toLowerCase(Locale.ROOT).equals(routeOrigin)) {
                return false;
            }
            if (modelPrefix != null
                    && !routeModel.startsWith(modelPrefix.trim().toLowerCase(Locale.ROOT))) {
                return false;
            }
            return true;
        }

        /**
         * Builds a truthful capability descriptor from this override.
         *
         * <p>Unset boolean fields default to conservative values: tools and text documents on,
         * everything else off. This prevents an incomplete override from accidentally advertising
         * capabilities the gateway does not actually support.
         */
        io.github.kongweiguang.ja.ai.model.ModelCapabilities toCapabilities() {
            boolean toolsValue = tools == null || tools;
            boolean structuredValue = structuredOutput != null && structuredOutput;
            boolean imageValue = image != null && image;
            boolean pdfValue = pdf != null && pdf;
            boolean textDocValue = textDocument == null || textDocument;
            boolean toolChoiceValue = toolChoice != null && toolChoice;

            java.util.Set<io.github.kongweiguang.ja.ai.model.MediaModality> modalities =
                    new java.util.LinkedHashSet<>();
            modalities.add(io.github.kongweiguang.ja.ai.model.MediaModality.TEXT);
            if (imageValue) {
                modalities.add(io.github.kongweiguang.ja.ai.model.MediaModality.IMAGE);
            }
            if (pdfValue) {
                modalities.add(io.github.kongweiguang.ja.ai.model.MediaModality.PDF);
            }
            if (textDocValue) {
                modalities.add(io.github.kongweiguang.ja.ai.model.MediaModality.TEXT_DOCUMENT);
            }

            java.util.Set<String> mimeTypes = RuntimeRouteFactory.mimeTypesFor(modalities);

            return new io.github.kongweiguang.ja.ai.model.ModelCapabilities(
                    toolsValue,
                    structuredValue,
                    structuredValue,
                    toolChoiceValue,
                    modalities,
                    mimeTypes,
                    io.github.kongweiguang.ja.ai.model.AttachmentLimits.defaults());
        }
    }

    /**
     * External MCP connection settings; headers remain server-side configuration only.
     *
     * @author kongweiguang
     */
    public static class McpServerProperties {
        private String id;
        private URI endpoint;
        private Map<String, String> headers = new LinkedHashMap<>();
        private Duration timeout = Duration.ofSeconds(5);
        private boolean requiresApproval = true;
        private String toolPrefix;
        private boolean deferTools;
        private boolean trustReadOnlyAnnotations;

        /** Returns the stable server identity. */
        public String getId() {
            return id;
        }

        /** Sets the stable server identity. */
        public void setId(String id) {
            this.id = id;
        }

        /** Returns the Streamable HTTP endpoint. */
        public URI getEndpoint() {
            return endpoint;
        }

        /** Sets the Streamable HTTP endpoint. */
        public void setEndpoint(URI endpoint) {
            this.endpoint = endpoint;
        }

        /** Returns optional transport headers without projecting them into API responses. */
        public Map<String, String> getHeaders() {
            return headers;
        }

        /** Sets optional transport headers. */
        public void setHeaders(Map<String, String> headers) {
            this.headers = headers == null ? new LinkedHashMap<>() : headers;
        }

        /** Returns the per-operation timeout. */
        public Duration getTimeout() {
            return timeout;
        }

        /** Sets the per-operation timeout. */
        public void setTimeout(Duration timeout) {
            this.timeout = timeout;
        }

        /** Returns whether remote calls require approval. */
        public boolean isRequiresApproval() {
            return requiresApproval;
        }

        /** Sets whether remote calls require approval. */
        public void setRequiresApproval(boolean requiresApproval) {
            this.requiresApproval = requiresApproval;
        }

        /** Returns the optional model-facing tool prefix. */
        public String getToolPrefix() {
            return toolPrefix;
        }

        /** Sets the optional model-facing tool prefix. */
        public void setToolPrefix(String toolPrefix) {
            this.toolPrefix = toolPrefix;
        }

        /** Returns whether discovered MCP tools default to deferred loading behind tool_search. */
        public boolean isDeferTools() {
            return deferTools;
        }

        /** Sets whether discovered MCP tools default to deferred loading behind tool_search. */
        public void setDeferTools(boolean deferTools) {
            this.deferTools = deferTools;
        }

        /** Returns whether read-only annotations from this MCP server may be trusted. */
        public boolean isTrustReadOnlyAnnotations() {
            return trustReadOnlyAnnotations;
        }

        /** Sets whether read-only annotations from this MCP server may be trusted. */
        public void setTrustReadOnlyAnnotations(boolean trustReadOnlyAnnotations) {
            this.trustReadOnlyAnnotations = trustReadOnlyAnnotations;
        }

        /** Prevents transport headers and URL credentials from appearing in diagnostic logs. */
        @Override
        public String toString() {
            return "McpServerProperties(id=" + id
                    + ", timeout=" + timeout
                    + ", requiresApproval=" + requiresApproval
                    + ", toolPrefix=" + toolPrefix
                    + ", endpoint=<redacted>"
                    + ", headers=<redacted>)";
        }
    }
}
