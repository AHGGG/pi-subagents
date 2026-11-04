import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChildSpeedExtension } from "../src/provider-speed.js";
import { buildInvocationTags } from "../src/ui/agent-widget.js";

type Handler = (event: { type: "before_provider_request"; payload: unknown }, ctx: ExtensionContext) => unknown;

describe("child provider speed", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "child-speed-"));
    path = join(dir, "speed.json");
    vi.stubEnv("PI_OPENAI_SPEED_STATE_FILE", path);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  function save(providers: Record<string, string>, ultrafastModels = ["gpt-6.1-sol", "gpt-6-astra"]) {
    writeFileSync(path, JSON.stringify({ version: 1, providers, ultrafastModels }));
  }
  async function harness() {
    let handler: Handler | undefined;
    const changed = vi.fn();
    await createChildSpeedExtension(changed).factory({ on: (event: string, callback: Handler) => {
      if (event === "before_provider_request") handler = callback;
    } } as unknown as ExtensionAPI);
    const abort = vi.fn();
    const request = async (provider = "openai", id = "gpt-6.1-sol", api = "openai-responses", payload: unknown = {}) => {
      const result = await handler?.({ type: "before_provider_request", payload }, { model: { provider, id, api }, abort } as unknown as ExtensionContext);
      return result === undefined ? payload : result;
    };
    return { request, changed, abort };
  }

  it("leaves absent state and off payloads untouched", async () => {
    const h = await harness();
    const payload = { service_tier: "auto" };
    expect(await h.request("openai", undefined, undefined, payload)).toBe(payload);
    save({ openai: "off" });
    expect(await h.request("openai", undefined, undefined, payload)).toBe(payload);
    expect(payload.service_tier).toBe("auto");
  });
  it("selects the actual provider and case-insensitive exact model each request", async () => {
    save({ openai: "ultrafast", custom: "fast", OpenAI: "off" });
    const h = await harness();
    expect(await h.request("openai", "GPT-6.1-SOL")).toMatchObject({ service_tier: "ultrafast" });
    expect(await h.request("openai", "gpt-6.1-sol-preview")).toMatchObject({ service_tier: "priority" });
    expect(h.changed).toHaveBeenLastCalledWith(expect.objectContaining({ requested: "ultrafast", effective: "fast" }));
    expect(await h.request("custom")).toMatchObject({ service_tier: "priority" });
    expect(await h.request("OpenAI")).toEqual({});
    expect(await h.request("missing")).toEqual({});
    expect(await h.request("openai", "gpt-6-astra", "openai-codex-responses")).toMatchObject({ service_tier: "ultrafast" });
  });
  it("reloads changed state on the same child, including whitelist changes", async () => {
    save({ openai: "fast" });
    const h = await harness();
    expect(await h.request()).toMatchObject({ service_tier: "priority" });
    save({ openai: "ultrafast" }, []);
    expect(await h.request()).toMatchObject({ service_tier: "priority" });
    save({ openai: "ultrafast" }, ["gpt-6.1-sol"]);
    expect(await h.request()).toMatchObject({ service_tier: "ultrafast" });
  });
  it("captures the state path once per factory without changing environment", async () => {
    save({ openai: "fast" });
    const h = await harness();
    const other = join(dir, "other.json");
    writeFileSync(other, JSON.stringify({ version: 1, providers: { openai: "off" } }));
    vi.stubEnv("PI_OPENAI_SPEED_STATE_FILE", other);
    expect(await h.request()).toMatchObject({ service_tier: "priority" });
    expect(process.env.PI_OPENAI_SPEED_STATE_FILE).toBe(other);
    expect(await (await harness()).request()).toEqual({});
  });
  it.each(["", "~/speed.json"])("resolves default and tilde state paths: %s", async (override) => {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PI_CODING_AGENT_DIR", dir);
    vi.stubEnv("PI_OPENAI_SPEED_STATE_FILE", override);
    const target = override ? path : join(dir, "openai-responses-speed.json");
    writeFileSync(target, JSON.stringify({ version: 1, providers: { openai: "fast" } }));
    expect(await (await harness()).request()).toMatchObject({ service_tier: "priority" });
  });
  it("does not mutate malformed payloads", async () => {
    save({ openai: "fast" });
    const h = await harness();
    expect(await h.request("openai", undefined, undefined, null)).toBeNull();
    expect(h.abort).not.toHaveBeenCalled();
  });
  it("does not inspect state or modify unsupported APIs", async () => {
    writeFileSync(path, "broken");
    const h = await harness();
    const payload = { service_tier: "auto" };
    expect(await h.request("openai", "gpt-6.1-sol", "openai-completions", payload)).toBe(payload);
    expect(h.abort).not.toHaveBeenCalled();
  });
  it.each(["broken", '{"version":2}', '{"version":1,"providers":[]}', '{"version":1,"providers":{"openai":"warp"}}', '{"version":1,"ultrafastModels":[""]}'])("aborts and reports invalid state: %s", async (contents) => {
    writeFileSync(path, contents);
    const h = await harness();
    await expect(h.request()).rejects.toThrow();
    expect(h.abort).toHaveBeenCalledOnce();
  });
  it("rejects unreadable state rather than silently turning off", async () => {
    vi.stubEnv("PI_OPENAI_SPEED_STATE_FILE", dir);
    const h = await harness();
    await expect(h.request()).rejects.toThrow();
    expect(h.abort).toHaveBeenCalledOnce();
  });
  it("keeps parallel provider requests independent", async () => {
    save({ openai: "ultrafast", custom: "fast" });
    const a = await harness();
    const b = await harness();
    const result = await Promise.all([a.request("openai"), b.request("custom")]);
    expect(result).toEqual([{ service_tier: "ultrafast" }, { service_tier: "priority" }]);
  });
});

it("shows effective and requested child speed in invocation status", () => {
  expect(buildInvocationTags({ speed: "fast", requestedSpeed: "ultrafast" }).tags).toContain("speed: fast (asked ultrafast)");
});
