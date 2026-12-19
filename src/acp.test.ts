import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { NanoGptAcpServer } from "./acp.js";

interface MockRequestRecord {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

async function startMockNanoGptServer(handlers: {
  readonly onChat?: (body: Record<string, unknown>, callIndex: number, res: http.ServerResponse) => void;
}) {
  const requests: Array<MockRequestRecord> = [];
  let chatCalls = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody: unknown = undefined;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    const url = req.url ?? "/";
    requests.push({ method: req.method ?? "GET", url, body: parsedBody });

    if (url.startsWith("/api/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "anthropic/claude-sonnet-4.6",
              name: "Claude Sonnet 4.6",
              owned_by: "anthropic",
              context_length: 200000,
              capabilities: { reasoning: true, tool_calling: true, vision: true },
              reasoning: { supported_efforts: ["low", "medium", "high"], default_effort: "medium" },
              supported_service_tiers: ["fast"],
              pricing: { prompt: 3, completion: 15 },
            },
            {
              id: "deepseek/deepseek-v3.2",
              name: "DeepSeek V3.2",
              owned_by: "deepseek",
              context_length: 131072,
              capabilities: { reasoning: false, tool_calling: false, vision: false },
              pricing: { prompt: 0.27, completion: 1.1 },
            },
          ],
        }),
      );
      return;
    }

    if (url.startsWith("/api/subscription/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "deepseek/deepseek-v3.2",
              name: "DeepSeek V3.2",
              owned_by: "deepseek",
              context_length: 131072,
              capabilities: { reasoning: true, tool_calling: true },
              subscription: { included: true },
            },
          ],
        }),
      );
      return;
    }

    if (url === "/api/subscription/v1/usage") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          active: true,
          daily: { used: 40, limit: 200, percentUsed: 20 },
          weekly: { used: 100, limit: 1000, percentUsed: 10 },
        }),
      );
      return;
    }

    if (url === "/api/check-balance") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ usd_balance: 12.5, nano_balance: 5 }));
      return;
    }

    if (url.endsWith("/chat/completions")) {
      const idx = chatCalls++;
      if (handlers.onChat) {
        handlers.onChat((parsedBody ?? {}) as Record<string, unknown>, idx, res);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Thinking..." } }] })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello from NanoGPT!" } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class AcpTestHarness {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly server: NanoGptAcpServer;
  readonly notifications: Array<Record<string, unknown>> = [];
  private readonly responses = new Map<number, (msg: Record<string, unknown>) => void>();
  private nextId = 1;
  private permissionHandler?: (params: Record<string, unknown>) => Record<string, unknown>;
  private buffer = "";

  constructor(
    options: { readonly env: NodeJS.ProcessEnv },
    onPermission?: (params: Record<string, unknown>) => Record<string, unknown>,
  ) {
    this.permissionHandler = onPermission;
    this.server = new NanoGptAcpServer({
      stdin: this.stdin,
      stdout: this.stdout,
      env: options.env,
    });
    this.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg["method"] === "string" && msg["id"] !== undefined) {
          // Incoming agent -> client request (session/request_permission)
          const result = this.permissionHandler
            ? this.permissionHandler((msg["params"] ?? {}) as Record<string, unknown>)
            : { outcome: { outcome: "selected", optionId: "allow_once" } };
          this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result })}\n`);
        } else if (typeof msg["method"] === "string") {
          this.notifications.push(msg);
        } else if (typeof msg["id"] === "number") {
          const resolve = this.responses.get(msg["id"]);
          if (resolve) {
            this.responses.delete(msg["id"]);
            resolve(msg);
          }
        }
      }
    });
    void this.server.run();
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.responses.set(id, resolve);
      this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    this.stdin.end();
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("NanoGptAcpServer", () => {
  it("initializes, requires auth when no key is configured, and lists live models once authenticated", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nanogpt-acp-test-"));
    const mock = await startMockNanoGptServer({});
    cleanups.push(async () => {
      await mock.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // Unauthenticated check
    const unauth = new AcpTestHarness({
      env: { NANOGPT_ACP_CONFIG_DIR: tmpDir, NANOGPT_BASE_URL: mock.baseUrl },
    });
    const initResp = await unauth.request("initialize", { protocolVersion: 1 });
    const initResult = initResp["result"] as Record<string, unknown>;
    expect(initResult["protocolVersion"]).toBe(1);
    expect((initResult["authMethods"] as Array<Record<string, unknown>>)[0]?.["type"]).toBe("terminal");

    const noKeySession = await unauth.request("session/new", { cwd: tmpDir, mcpServers: [] });
    expect((noKeySession["error"] as Record<string, unknown>)?.["code"]).toBe(-32000);
    unauth.close();

    // Authenticated check
    const authed = new AcpTestHarness({
      env: {
        NANOGPT_ACP_CONFIG_DIR: tmpDir,
        NANOGPT_BASE_URL: mock.baseUrl,
        NANOGPT_API_KEY: "sk-nano-test",
      },
    });
    await authed.request("initialize", { protocolVersion: 1 });
    const sessionResp = await authed.request("session/new", { cwd: tmpDir, mcpServers: [] });
    const sessionResult = sessionResp["result"] as Record<string, unknown>;
    const sessionId = sessionResult["sessionId"] as string;
    expect(sessionId).toMatch(/^ng_/);

    const models = sessionResult["models"] as {
      currentModelId: string;
      availableModels: Array<{ modelId: string; _meta?: Record<string, unknown> }>;
    };
    expect(models.currentModelId).toBe("anthropic/claude-sonnet-4.6");
    expect(models.availableModels).toHaveLength(2);
    expect(models.availableModels[0]?._meta?.["supportsReasoningEffort"]).toBe(true);
    expect(models.availableModels[1]?._meta?.["supportsReasoningEffort"]).toBe(false);

    // Test web_search option + streaming prompt
    await authed.request("session/set_config_option", {
      sessionId,
      configId: "web_search",
      value: "deep",
    });
    const promptResp = await authed.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Hi" }],
    });
    expect((promptResp["result"] as Record<string, unknown>)["stopReason"]).toBe("end_turn");

    const chatReq = mock.requests.find((r) => r.url.endsWith("/chat/completions"));
    expect((chatReq?.body as Record<string, unknown>)["model"]).toBe(
      "anthropic/claude-sonnet-4.6:online/linkup-deep",
    );

    const updates = authed.notifications
      .filter((n) => n["method"] === "session/update")
      .map((n) => (n["params"] as Record<string, unknown>)["update"] as Record<string, unknown>);
    expect(updates.some((u) => u["sessionUpdate"] === "agent_thought_chunk")).toBe(true);
    expect(updates.some((u) => u["sessionUpdate"] === "agent_message_chunk")).toBe(true);
    expect(updates.some((u) => u["sessionUpdate"] === "usage_update")).toBe(true);

    // Test /usage slash command
    const usageResp = await authed.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/usage" }],
    });
    expect((usageResp["result"] as Record<string, unknown>)["stopReason"]).toBe("end_turn");

    // Test switching catalog_mode to subscription
    const modeResp = await authed.request("session/set_config_option", {
      sessionId,
      configId: "catalog_mode",
      value: "subscription",
    });
    const nextOptions = (modeResp["result"] as Record<string, unknown>)["configOptions"] as Array<{
      id: string;
      options: Array<{ value: string }>;
    }>;
    const modelOpt = nextOptions.find((o) => o.id === "model");
    expect(modelOpt?.options).toHaveLength(1);

    authed.close();
  });

  it("executes workspace tools with ACP permission roundtrip and diff content", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nanogpt-acp-tools-"));
    const mock = await startMockNanoGptServer({
      onChat: (_body, callIndex, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (callIndex === 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_write_1",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "hello.txt", content: "hello world\n" }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Created hello.txt." } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      },
    });
    cleanups.push(async () => {
      await mock.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const permissionRequests: Array<Record<string, unknown>> = [];
    const harness = new AcpTestHarness(
      {
        env: {
          NANOGPT_ACP_CONFIG_DIR: tmpDir,
          NANOGPT_BASE_URL: mock.baseUrl,
          NANOGPT_API_KEY: "sk-nano-test",
        },
      },
      (params) => {
        permissionRequests.push(params);
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
    );

    await harness.request("initialize", { protocolVersion: 1 });
    const sessionResp = await harness.request("session/new", { cwd: tmpDir, mcpServers: [] });
    const sessionId = (sessionResp["result"] as Record<string, unknown>)["sessionId"] as string;

    const promptResp = await harness.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Create hello.txt" }],
    });
    expect((promptResp["result"] as Record<string, unknown>)["stopReason"]).toBe("end_turn");
    expect(permissionRequests).toHaveLength(1);
    expect(await fs.readFile(path.join(tmpDir, "hello.txt"), "utf8")).toBe("hello world\n");

    const diffUpdates = harness.notifications
      .filter((n) => n["method"] === "session/update")
      .map((n) => (n["params"] as Record<string, unknown>)["update"] as Record<string, unknown>)
      .filter((u) => u["sessionUpdate"] === "tool_call_update" && u["status"] === "completed");
    expect(diffUpdates.length).toBeGreaterThan(0);

    harness.close();
  });
});
