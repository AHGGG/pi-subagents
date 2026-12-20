import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, type InlineExtension } from "@earendil-works/pi-coding-agent";

export type ProviderSpeed = "off" | "fast" | "ultrafast";

export interface ChildSpeedSelection {
  provider: string;
  modelId: string;
  requested: ProviderSpeed;
  effective: ProviderSpeed;
}

export const CHILD_SPEED_EXTENSION_NAME = "pi-subagents-provider-speed";
const DEFAULT_ULTRAFAST_MODELS = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra"];

function readState(path: string): { providers: Record<string, ProviderSpeed>; ultrafastModels: string[] } {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { providers: {}, ultrafastModels: DEFAULT_ULTRAFAST_MODELS };
    }
    throw new Error(`Cannot read OpenAI speed state ${path}: ${String(error)}`);
  }
  try {
    const state: unknown = JSON.parse(raw);
    if (!state || typeof state !== "object" || Array.isArray(state) || !("version" in state) || state.version !== 1) {
      throw new Error("expected version 1 state object");
    }
    const providers = "providers" in state ? state.providers : {};
    const ultrafastModels = "ultrafastModels" in state ? state.ultrafastModels : DEFAULT_ULTRAFAST_MODELS;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)
      || Object.values(providers).some(mode => mode !== "off" && mode !== "fast" && mode !== "ultrafast")) {
      throw new Error("providers must map exact provider names to off, fast, or ultrafast");
    }
    if (!Array.isArray(ultrafastModels) || ultrafastModels.some(id => typeof id !== "string" || !id.trim())) {
      throw new Error("ultrafastModels must be an array of nonempty model IDs");
    }
    return { providers: providers as Record<string, ProviderSpeed>, ultrafastModels };
  } catch (error) {
    throw new Error(`Invalid OpenAI speed state ${path}: ${String(error)}`);
  }
}

/** Internal request policy, retained even when user extensions are disabled. */
export function createChildSpeedExtension(
  onChange?: (selection: ChildSpeedSelection | undefined) => void,
  onError?: (error: Error) => void,
): InlineExtension {
  return {
    name: CHILD_SPEED_EXTENSION_NAME,
    hidden: true,
    factory: pi => {
      // Capture the path, never mutate process.env: children share a process.
      const override = process.env.PI_OPENAI_SPEED_STATE_FILE;
      const expanded = override === "~" ? homedir()
        : override?.startsWith("~/") || override?.startsWith("~\\") ? join(homedir(), override.slice(2)) : override;
      const path = expanded ? resolve(expanded) : join(resolve(getAgentDir()), "openai-responses-speed.json");
      pi.on("before_provider_request", (event, ctx) => {
        const model = ctx.model;
        if (!model || (model.api !== "openai-responses" && model.api !== "openai-codex-responses")) {
          onChange?.(undefined);
          return;
        }
        if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return;
        try {
          const state = readState(path);
          const requested = Object.hasOwn(state.providers, model.provider) ? state.providers[model.provider] : "off";
          const effective = requested === "ultrafast" && !state.ultrafastModels.some(id => id.toLowerCase() === model.id.toLowerCase())
            ? "fast" : requested;
          onChange?.({ provider: model.provider, modelId: model.id, requested, effective });
          if (effective === "off") return;
          return { ...event.payload, service_tier: effective === "fast" ? "priority" : "ultrafast" };
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          onError?.(failure);
          // Pi reports hook exceptions but continues dispatch. Its context abort
          // signals cancellation synchronously, preventing the outgoing request.
          ctx.abort();
          throw failure;
        }
      });
    },
  };
}
