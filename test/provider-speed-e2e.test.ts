import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { type AgentSession, type ExtensionAPI, type ExtensionContext, ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { runMentionClone } from "../src/mention-clone.js";
import { getModel } from "./helpers/pi-ai.js";

vi.setConfig({ testTimeout: 30_000 });

describe("child speed through real SDK and local HTTP", () => {
  let dir: string;
  let state: string;
  let server: Server;
  let baseUrl: string;
  let sockets: WebSocketServer | undefined;
  let requests: Record<string, unknown>[];
  const sessions: AgentSession[] = [];
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "child-speed-http-"));
    state = join(dir, "speed.json");
    vi.stubEnv("PI_CODING_AGENT_DIR", dir);
    vi.stubEnv("PI_OPENAI_SPEED_STATE_FILE", state);
    requests = [];
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      requests.push(JSON.parse((req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body).toString()));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_test", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } })}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP address");
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
    registerAgents(new Map([["speed-test", { name: "speed-test", description: "test", extensions: false, skills: false, persistSession: false, builtinToolNames: [], systemPrompt: "test", promptMode: "replace" }]]));
  });
  afterEach(async () => {
    for (const session of sessions.splice(0)) session.dispose();
    if (sockets) {
      for (const client of sockets.clients) client.terminate();
      await new Promise<void>((resolve) => sockets?.close(() => resolve()));
      sockets = undefined;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  function save(providers: Record<string, string>) {
    writeFileSync(state, JSON.stringify({ version: 1, providers, ultrafastModels: ["gpt-6.1-sol", "gpt-6-astra"] }));
  }
  async function run(provider = "custom", id = "gpt-6.1-sol", clone = false, api: "openai-responses" | "openai-codex-responses" = "openai-responses", isolated = true) {
    const model = { ...getModel("openai", "gpt-5"), provider, id, baseUrl, api };
    const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    const apiKey = api === "openai-codex-responses"
      ? `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "local-account" } })).toString("base64")}.test` : "local-test";
    runtime.registerProvider(provider, { baseUrl, api, apiKey, models: [model] });
    const modelRegistry = {
      runtime,
      find: () => model, getAll: () => [model], getAvailable: () => [model],
      hasConfiguredAuth: () => true, isUsingOAuth: () => false,
      getApiKeyAndHeaders: async () => ({ apiKey: "local-test", headers: {} }),
      registerProvider: () => {}, unregisterProvider: () => {},
    };
    const ctx = { cwd: dir, model, modelRegistry, getSystemPrompt: () => "test", isProjectTrusted: () => true, sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
    if (clone) {
      const result = await runMentionClone({ ctx, type: "speed-test", message: "test", agentTool: { name: "Agent", label: "Agent", description: "test", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) } as unknown as ToolDefinition });
      return { failure: result.error };
    }
    return runAgent(ctx, "speed-test", "test", {
      pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as ExtensionAPI,
      isolated, model, onSessionCreated: (session) => sessions.push(session),
    });
  }
  it("injects speed even with isolated and extensions:false, then rereads on resume", async () => {
    save({ custom: "ultrafast" });
    const first = await run("custom", "gpt-5");
    expect(first.failure).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].service_tier).toBe("priority");
    save({ custom: "fast" });
    const resumed = await resumeAgent(sessions[0], "again", { type: "speed-test" });
    expect(resumed.failure).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[1].service_tier).toBe("priority");
    save({ custom: "off" });
    await resumeAgent(sessions[0], "again", { type: "speed-test" });
    expect(requests).toHaveLength(3);
    expect(requests[2]).not.toHaveProperty("service_tier");
  });
  it("sends independent tiers for parallel children on different providers", async () => {
    save({ custom: "ultrafast", second: "fast" });
    const results = await Promise.all([run("custom"), run("second")]);
    expect(results.map((r) => r.failure)).toEqual([undefined, undefined]);
    expect(requests.map((r) => r.service_tier).sort()).toEqual(["priority", "ultrafast"]);
  });
  it("malformed state aborts before any HTTP request and surfaces the policy error", async () => {
    writeFileSync(state, "broken");
    const result = await run();
    expect(requests).toHaveLength(0);
    expect(result.failure).toMatch(/speed|state|JSON/i);
  });
  it("malformed state on resume also prevents HTTP", async () => {
    save({ custom: "fast" });
    await run();
    writeFileSync(state, "broken");
    const result = await resumeAgent(sessions[0], "again", { type: "speed-test" });
    expect(requests).toHaveLength(1);
    expect(result.failure).toMatch(/speed|state|JSON/i);
  });
  it("applies fallback and invalid-state rejection to the off-screen mention clone", async () => {
    save({ custom: "ultrafast" });
    await run("custom", "gpt-5", true);
    expect(requests).toHaveLength(1);
    expect(requests[0].service_tier).toBe("priority");
    writeFileSync(state, "broken");
    const result = await run("custom", "gpt-5", true);
    expect(requests).toHaveLength(1);
    expect(result.failure).toMatch(/speed|state|JSON/i);
  });

  it("applies default GPT-6.2 Sol Ultrafast eligibility to Codex SSE and aborts invalid state", async () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ transport: "sse" }));
    writeFileSync(state, JSON.stringify({ version: 1, providers: { openai: "ultrafast" } }));
    const result = await run("openai", "gpt-6.2-sol", false, "openai-codex-responses");
    expect(result.failure).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].service_tier).toBe("ultrafast");
    writeFileSync(state, "broken");
    const rejected = await run("openai", "gpt-6.2-sol", false, "openai-codex-responses");
    expect(rejected.failure).toMatch(/speed|state|JSON/i);
    expect(requests).toHaveLength(1);
  });

  it("uses the Codex WebSocket response.create tier and reapplies policy on resume", async () => {
    const frames: Record<string, unknown>[] = [];
    sockets = new WebSocketServer({ server });
    sockets.on("connection", socket => {
      socket.on("message", data => {
        frames.push(JSON.parse(data.toString()));
        socket.send(JSON.stringify({ type: "response.completed", response: { id: `resp_ws_${frames.length}`, status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } }));
      });
    });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ transport: "websocket" }));
    save({ custom: "ultrafast" });
    const result = await run("custom", "gpt-6-astra", false, "openai-codex-responses");
    expect(result.failure).toBeUndefined();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "response.create", service_tier: "ultrafast" });
    expect(requests).toHaveLength(0);
    save({ custom: "fast" });
    const resumed = await resumeAgent(sessions[0], "again", { type: "speed-test" });
    expect(resumed.failure).toBeUndefined();
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ type: "response.create", service_tier: "priority" });
    writeFileSync(state, "broken");
    const rejected = await resumeAgent(sessions[0], "again", { type: "speed-test" });
    expect(rejected.failure).toMatch(/speed|state|JSON/i);
    expect(frames).toHaveLength(2);
    expect(requests).toHaveLength(0);
  });

  it("retains the internal policy through an empty extension allowlist and exclusion", async () => {
    registerAgents(new Map([["speed-test", { name: "speed-test", description: "test", extensions: [], excludeExtensions: ["pi-subagents-provider-speed"], skills: false, persistSession: false, builtinToolNames: [], systemPrompt: "test", promptMode: "replace" }]]));
    save({ custom: "ultrafast" });
    const result = await run("custom", "gpt-5", false, "openai-responses", false);
    expect(result.failure).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].service_tier).toBe("priority");
  });

});
