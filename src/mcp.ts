import type { NanoGptToolDefinition } from "./api.js";

export interface AcpMcpServerConfig {
  readonly type?: string;
  readonly name: string;
  readonly url?: string;
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface McpToolEntry {
  readonly qualifiedName: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly definition: NanoGptToolDefinition;
}

export interface McpBridge {
  readonly tools: ReadonlyArray<McpToolEntry>;
  readonly callTool: (
    qualifiedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ readonly isError: boolean; readonly text: string }>;
  readonly close: () => Promise<void>;
}

interface HttpServerConnection {
  readonly name: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  sessionId?: string;
  nextId: number;
}

const MCP_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeIdentifier(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "") || "server";
}

function parseJsonOrSse(bodyText: string, contentType: string): unknown {
  if (contentType.includes("text/event-stream")) {
    const dataLines: Array<string> = [];
    for (const line of bodyText.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const content = line.slice(5);
        dataLines.push(content.startsWith(" ") ? content.slice(1) : content);
      }
    }
    const lastPayload = dataLines.at(-1);
    if (!lastPayload) return undefined;
    try {
      return JSON.parse(lastPayload);
    } catch {
      return undefined;
    }
  }
  try {
    return JSON.parse(bodyText);
  } catch {
    return undefined;
  }
}

async function mcpRpcCall(
  conn: HttpServerConnection,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const id = conn.nextId++;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MCP_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const headers: Record<string, string> = {
      ...conn.headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (conn.sessionId) {
      headers["mcp-session-id"] = conn.sessionId;
    }
    const response = await fetch(conn.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      redirect: "error",
      signal: controller.signal,
    });
    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId) conn.sessionId = nextSessionId;
    if (!response.ok) {
      throw new Error(`MCP ${method} failed with HTTP ${response.status}`);
    }
    const text = await response.text();
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const parsed = parseJsonOrSse(text, contentType);
    if (isRecord(parsed) && isRecord(parsed["error"])) {
      const msg =
        typeof parsed["error"]["message"] === "string"
          ? parsed["error"]["message"]
          : "MCP server returned an error";
      throw new Error(msg);
    }
    return isRecord(parsed) ? parsed["result"] : undefined;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function mcpNotify(
  conn: HttpServerConnection,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  const headers: Record<string, string> = {
    ...conn.headers,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (conn.sessionId) headers["mcp-session-id"] = conn.sessionId;
  await fetch(conn.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method, params }),
    redirect: "error",
  }).catch(() => undefined);
}

export async function connectMcpServers(
  servers: ReadonlyArray<AcpMcpServerConfig> | undefined,
): Promise<McpBridge> {
  const connections = new Map<string, HttpServerConnection>();
  const tools: Array<McpToolEntry> = [];
  const toolByQualifiedName = new Map<string, { conn: HttpServerConnection; toolName: string }>();

  for (const server of servers ?? []) {
    if (!server.url || (server.type && server.type !== "http" && server.type !== "sse")) {
      continue;
    }
    const headers: Record<string, string> = {};
    for (const h of server.headers ?? []) {
      if (h.name.trim()) headers[h.name.trim()] = h.value;
    }
    const conn: HttpServerConnection = {
      name: server.name || "mcp",
      url: server.url,
      headers,
      nextId: 1,
    };
    try {
      await mcpRpcCall(conn, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "nanogpt-acp", version: "0.1.0" },
      });
      await mcpNotify(conn, "notifications/initialized", {});
      const listResult = await mcpRpcCall(conn, "tools/list", {});
      const rawTools =
        isRecord(listResult) && Array.isArray(listResult["tools"]) ? listResult["tools"] : [];
      const prefix = sanitizeIdentifier(conn.name);
      for (const rawTool of rawTools) {
        if (!isRecord(rawTool) || typeof rawTool["name"] !== "string") continue;
        const toolName = rawTool["name"].trim();
        if (!toolName) continue;
        const qualifiedName = `mcp__${prefix}__${sanitizeIdentifier(toolName)}`;
        if (toolByQualifiedName.has(qualifiedName)) continue;
        const description =
          typeof rawTool["description"] === "string"
            ? rawTool["description"]
            : `MCP tool ${toolName} from ${conn.name}`;
        const inputSchema = isRecord(rawTool["inputSchema"])
          ? rawTool["inputSchema"]
          : { type: "object", properties: {} };
        tools.push({
          qualifiedName,
          serverName: conn.name,
          toolName,
          definition: {
            type: "function",
            function: {
              name: qualifiedName,
              description,
              parameters: inputSchema,
            },
          },
        });
        toolByQualifiedName.set(qualifiedName, { conn, toolName });
      }
      connections.set(conn.name, conn);
    } catch {
      // Non-fatal: keep the session working even if an MCP server is unreachable.
    }
  }

  return {
    tools,
    callTool: async (qualifiedName, args, signal) => {
      const target = toolByQualifiedName.get(qualifiedName);
      if (!target) {
        return { isError: true, text: `Error: Unknown MCP tool \`${qualifiedName}\`.` };
      }
      try {
        const result = await mcpRpcCall(
          target.conn,
          "tools/call",
          { name: target.toolName, arguments: args },
          signal,
        );
        const isError = isRecord(result) && result["isError"] === true;
        const content = isRecord(result) && Array.isArray(result["content"]) ? result["content"] : [];
        const parts: Array<string> = [];
        for (const item of content) {
          if (isRecord(item) && typeof item["text"] === "string") {
            parts.push(item["text"]);
          } else if (item !== undefined) {
            parts.push(JSON.stringify(item));
          }
        }
        return {
          isError,
          text: parts.length > 0 ? parts.join("\n") : JSON.stringify(result ?? {}),
        };
      } catch (err) {
        return {
          isError: true,
          text: `MCP tool error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    close: async () => {
      await Promise.all(
        [...connections.values()].map(async (conn) => {
          if (!conn.sessionId) return;
          await fetch(conn.url, {
            method: "DELETE",
            headers: { ...conn.headers, "mcp-session-id": conn.sessionId },
            redirect: "error",
          }).catch(() => undefined);
        }),
      );
      connections.clear();
    },
  };
}
