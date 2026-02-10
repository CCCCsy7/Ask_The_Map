import { type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export type McpToolError = {
  message: string;
  retryable: boolean;
};

export type McpToolCall = {
  tool: string;
  args: Record<string, unknown>;
};

export type McpToolCallResult = {
  tool: string;
  ok: boolean;
  result?: unknown;
  error?: McpToolError;
};

export interface McpTool<TParams extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: TParams;
  execute(args: Static<TParams>, signal: AbortSignal | undefined): Promise<unknown>;
}

export type McpToolAny = McpTool<TSchema>;

export function validateToolArgs<TParams extends TSchema>(
  schema: TParams,
  value: unknown,
): { ok: true; value: Static<TParams> } | { ok: false; error: string } {
  if (!Value.Check(schema, value)) {
    const errors = [...Value.Errors(schema, value)];
    const first = errors[0];
    const path = first?.path ? `${first.path}: ` : "";
    return { ok: false, error: `${path}${first?.message ?? "invalid args"}` };
  }
  return { ok: true, value: value as Static<TParams> };
}
