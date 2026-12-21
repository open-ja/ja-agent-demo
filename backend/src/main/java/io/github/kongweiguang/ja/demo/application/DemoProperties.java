/* SPDX-License-Identifier: Apache-2.0 */
package io.github.kongweiguang.ja.demo.application;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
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
