import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));

it("propagates request-time effective speed into record and list status", async () => {
  const manager = new AgentManager(() => {});
  let update: Parameters<typeof runAgent>[3]["onSpeedChange"];
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
    update = options.onSpeedChange;
    update?.({ provider: "custom", modelId: "gpt-5", requested: "ultrafast", effective: "fast" });
    return { responseText: "done", session: { dispose: vi.fn() } as never, aborted: false, steered: false };
  });
  try {
    const id = manager.spawn({} as ExtensionAPI, { cwd: "/tmp" } as ExtensionContext, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)?.promise;
    expect(manager.getRecord(id)?.invocation).toMatchObject({ speed: "fast", requestedSpeed: "ultrafast" });
    expect(manager.getCapacitySnapshot().agents.find(agent => agent.id === id)).toMatchObject({ speed: "fast", requestedSpeed: "ultrafast" });
    update?.({ provider: "custom", modelId: "gpt-6-astra", requested: "ultrafast", effective: "ultrafast" });
    expect(manager.getRecord(id)?.invocation).toMatchObject({ speed: "ultrafast", requestedSpeed: "ultrafast" });
    update?.(undefined);
    expect(manager.getCapacitySnapshot().agents.find(agent => agent.id === id)).not.toHaveProperty("speed");
  } finally {
    manager.dispose();
  }
});
