import type { Logger } from "pino";

import { createGoogleMapsMcpTools } from "./google-maps";
import { createMapboxMcpTools } from "./mapbox";
import type { McpToolAny, McpToolCall, McpToolCallResult } from "./types";
import { validateToolArgs } from "./types";

export type McpRegistryOptions = {
  googleMapsApiKey?: string;
  googleMapsApiUrl?: string;
  googleRoutesApiUrl?: string;
  mapboxAccessToken?: string;
  mapboxApiUrl?: string;
  timeoutMs?: number;
  logger?: Logger;
};

export class McpRegistry {
  private readonly tools = new Map<string, McpToolAny>();
  private readonly timeoutMs: number;
  private readonly logger?: Logger;

  constructor(tools: McpToolAny[], opts: { timeoutMs: number; logger?: Logger }) {
    for (const tool of tools) this.tools.set(tool.name, tool);
    this.timeoutMs = opts.timeoutMs;
    this.logger = opts.logger;
  }

  listTools(): Array<{ name: string; description: string }> {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description }));
  }

  async call(call: McpToolCall, signal: AbortSignal | undefined): Promise<McpToolCallResult> {
    const tool = this.tools.get(call.tool);
    if (!tool) {
      return {
        tool: call.tool,
        ok: false,
        error: { message: `Unknown tool: ${call.tool}`, retryable: false },
      };
    }

    const validated = validateToolArgs(tool.parameters, call.args);
    if (!validated.ok) {
      return {
        tool: call.tool,
        ok: false,
        error: { message: `Invalid args: ${validated.error}`, retryable: false },
      };
    }

    const { signal: combinedSignal, cleanup } = createCombinedAbortSignal(signal, this.timeoutMs);
    try {
      const result = await tool.execute(validated.value as never, combinedSignal);
      return { tool: call.tool, ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableError(err);
      this.logger?.warn({ tool: call.tool, err }, "mcp.tool.error");
      return { tool: call.tool, ok: false, error: { message, retryable } };
    } finally {
      cleanup();
    }
  }

  async callBatch(
    calls: McpToolCall[],
    signal: AbortSignal | undefined,
  ): Promise<McpToolCallResult[]> {
    const results: McpToolCallResult[] = [];
    for (const call of calls) {
      results.push(await this.call(call, signal));
    }
    return results;
  }
}

export function createMcpRegistry(opts: McpRegistryOptions): McpRegistry {
  const tools: McpToolAny[] = [
    ...createGoogleMapsMcpTools({
      apiKey: opts.googleMapsApiKey,
      baseUrl: opts.googleMapsApiUrl,
      routesBaseUrl: opts.googleRoutesApiUrl,
    }),
    ...createMapboxMcpTools({
      accessToken: opts.mapboxAccessToken,
      baseUrl: opts.mapboxApiUrl,
    }),
  ];

  return new McpRegistry(tools, { timeoutMs: opts.timeoutMs ?? 15_000, logger: opts.logger });
}

function isRetryableError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError") return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(msg)) return true;
  if (/HTTP 5\d\d/.test(msg)) return true;
  return false;
}

function createCombinedAbortSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);

  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener("abort", onAbort, { once: true });
  }

  const cleanup = () => {
    clearTimeout(timeoutId);
    if (parent) parent.removeEventListener("abort", onAbort);
  };

  return { signal: controller.signal, cleanup };
}
