export interface Config {
  tenantManagement?: {
    /**
     * Public MCP endpoint shown to customers on the workspace access page and
     * in the ready email. Defaults to https://api.<platform.domain>/mcp.
     * Never set it to an in-cluster address.
     * @visibility backend
     */
    mcpUrl?: string;
    workspaceReady?: {
      enabled?: boolean;
      from?: string;
      maxObservationAgeSeconds?: number;
      maxFutureClockSkewSeconds?: number;
      /** @visibility secret */
      resendApiKey?: string;
    };
  };
}
