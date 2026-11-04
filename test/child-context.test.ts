import { describe, expect, it, vi } from "vitest";
import { inChildSessionContext, runInChildSessionContext } from "../src/child-context.js";
import subagentsExtension from "../src/index.js";

describe("child session async context", () => {
  it("is scoped to the child async branch", async () => {
    const shared = Reflect.get(globalThis, Symbol.for("pi-subagents:child-context:v1")) as { getStore(): unknown };
    expect(inChildSessionContext()).toBe(false);
    expect(shared.getStore()).not.toBe(true);
    await runInChildSessionContext(async () => {
      expect(inChildSessionContext()).toBe(true);
      expect(shared.getStore()).toBe(true);
      await Promise.resolve();
      expect(inChildSessionContext()).toBe(true);
    });
    expect(inChildSessionContext()).toBe(false);
    expect(shared.getStore()).not.toBe(true);
  });

  it("prevents a child resource load from creating another extension manager", async () => {
    const pi = new Proxy({}, {
      get: vi.fn(() => {
        throw new Error("child extension factory must be a no-op");
      }),
    });

    await runInChildSessionContext(async () => {
      expect(() => subagentsExtension(pi as any)).not.toThrow();
    });
  });
});
