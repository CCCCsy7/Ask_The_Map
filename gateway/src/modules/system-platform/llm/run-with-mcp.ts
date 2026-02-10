import type { Logger } from "pino";

import type { McpRegistry } from "../mcp/registry";
import type { McpToolCall, McpToolCallResult } from "../mcp/types";
import type { AskTheMapAgentPool } from "./pi-agent";
import type { ImageContent } from "@mariozechner/pi-ai";

type McpRequest = {
  type: "mcp_request";
  calls: McpToolCall[];
};

export async function runAskTheMapWithMcp(options: {
  agentPool: AskTheMapAgentPool;
  mcp: McpRegistry;
  chatId: string;
  userText: string;
  userImages?: ImageContent[];
  logger?: Logger;
}): Promise<string> {
  const maxRounds = resolveInt(process.env.MCP_MAX_ROUNDS, 20, 1);
  const maxCallsPerRound = resolveInt(process.env.MCP_MAX_CALLS_PER_ROUND, 4, 1);
  const maxRetries = resolveInt(process.env.MCP_MAX_TOOL_RETRIES, 2, 0);
  const retryDelayMs = resolveInt(process.env.MCP_TOOL_RETRY_DELAY_MS, 800, 0);
  const finalAnswerOnLimit = resolveBool(process.env.MCP_FINAL_ANSWER_ON_LIMIT, true);
  const allowRawToolRequest = resolveBool(process.env.MCP_ALLOW_RAW_TOOL_REQUEST, true);

  const originalUserText = options.userText;
  let promptText = originalUserText;
  let lastAssistantText = "";
  let lastResults: McpToolCallResult[] | null = null;

  for (let round = 0; round < maxRounds; round += 1) {
    const images =
      round === 0 && options.userImages && options.userImages.length > 0
        ? options.userImages
        : undefined;
    lastAssistantText = await options.agentPool.prompt(
      options.chatId,
      promptText,
      images ? { images } : undefined,
    );
    if (!lastAssistantText.trim()) {
      return "The system could not generate a usable reply right now. Please try again later.";
    }

    const request = tryParseMcpRequest(lastAssistantText);
    if (!request) return lastAssistantText;

    const calls = request.calls.slice(0, maxCallsPerRound);
    if (request.calls.length > maxCallsPerRound) {
      options.logger?.warn(
        { chatId: options.chatId, requested: request.calls.length, capped: maxCallsPerRound },
        "mcp.calls.capped",
      );
    }

    const results = await callBatchWithRetry({
      mcp: options.mcp,
      calls,
      maxRetries,
      retryDelayMs,
      logger: options.logger,
      chatId: options.chatId,
    });
    lastResults = results;
    promptText = formatToolResultsMessage({ userText: originalUserText, calls, results });
  }

  // If the model keeps asking for tools, fail safe without leaking internal JSON to WhatsApp.
  if (tryParseMcpRequest(lastAssistantText)) {
    if (finalAnswerOnLimit) {
      const finalPrompt = formatFinalAnswerMessage({
        userText: originalUserText,
        results: lastResults,
      });
      const finalText = await options.agentPool.prompt(options.chatId, finalPrompt);
      if (finalText.trim()) {
        if (tryParseMcpRequest(finalText)) {
          return allowRawToolRequest
            ? finalText
            : "The system is still waiting for tool results. Please retry later or provide more specific details.";
        }
        return finalText;
      }
      return "The system could not generate a usable reply right now. Please try again later.";
    }
    return "I need map data to continue, but this request has reached the tool-call limit for this round. You can:\n- Narrow scope or provide more specific details (origin, destination, time, transport mode)\n- Or try again later";
  }
  return lastAssistantText;
}

function tryParseMcpRequest(text: string): McpRequest | null {
  const trimmed = text.trim();
  const jsonText = extractJson(trimmed);
  if (!jsonText) return null;

  let obj: unknown;
  try {
    obj = JSON.parse(jsonText) as unknown;
  } catch {
    return null;
  }

  const type = (obj as { type?: unknown }).type;
  if (type !== "mcp_request") return null;

  const calls = (obj as { calls?: unknown }).calls;
  if (!Array.isArray(calls) || calls.length === 0) return null;

  const normalized: McpToolCall[] = [];
  for (const item of calls) {
    const tool = (item as { tool?: unknown }).tool;
    const args = (item as { args?: unknown }).args;
    if (typeof tool !== "string" || !tool.trim()) return null;
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    normalized.push({ tool, args: args as Record<string, unknown> });
  }

  return { type: "mcp_request", calls: normalized };
}

function extractJson(text: string): string | null {
  if (text.startsWith("{") && text.endsWith("}")) return text;

  // Allow fenced JSON blocks: ```json ... ```
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    const inner = fenceMatch[1]?.trim();
    if (inner && inner.startsWith("{") && inner.endsWith("}")) return inner;
  }

  // Fallback: attempt to locate a JSON object inside the text.
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) {
    const candidate = text.slice(first, last + 1).trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) return candidate;
  }
  return null;
}

function formatToolResultsMessage(input: {
  userText: string;
  calls: McpToolCall[];
  results: McpToolCallResult[];
}): string {
  return [
    "[System] The user's original request is:",
    input.userText,
    "",
    "[System] You just requested MCP tool calls. Tool execution results are below (for answer generation only; do not forward verbatim):",
    "",
    JSON.stringify(
      {
        type: "mcp_results",
        results: input.results,
      },
      null,
      2,
    ),
    "",
    "Now generate the final English text to send back to WhatsApp based on the user's original request and the tool results above. Output only the final text.",
  ].join("\n");
}

function formatFinalAnswerMessage(input: {
  userText: string;
  results: McpToolCallResult[] | null;
}): string {
  return [
    "[System] Tool-call rounds have reached the limit. Do not request more tools.",
    "[System] The user's original request is:",
    input.userText,
    "",
    "[System] The most recent tool results are (if any):",
    input.results ? JSON.stringify({ type: "mcp_results", results: input.results }, null, 2) : "None",
    "",
    "Based on available information, provide the best feasible English reply directly. If information is insufficient, state it clearly and provide next-step suggestions.",
  ].join("\n");
}

async function callBatchWithRetry(input: {
  mcp: McpRegistry;
  calls: McpToolCall[];
  maxRetries: number;
  retryDelayMs: number;
  logger?: Logger;
  chatId: string;
}): Promise<McpToolCallResult[]> {
  const results: McpToolCallResult[] = [];
  for (const call of input.calls) {
    results.push(
      await callWithRetry({
        mcp: input.mcp,
        call,
        maxRetries: input.maxRetries,
        retryDelayMs: input.retryDelayMs,
        logger: input.logger,
        chatId: input.chatId,
      }),
    );
  }
  return results;
}

async function callWithRetry(input: {
  mcp: McpRegistry;
  call: McpToolCall;
  maxRetries: number;
  retryDelayMs: number;
  logger?: Logger;
  chatId: string;
}): Promise<McpToolCallResult> {
  let attempt = 0;
  while (true) {
    const result = await input.mcp.call(input.call, undefined);
    const retryable = result.ok ? false : result.error?.retryable;
    if (!retryable || attempt >= input.maxRetries) return result;

    attempt += 1;
    input.logger?.warn(
      { chatId: input.chatId, tool: input.call.tool, attempt, maxRetries: input.maxRetries },
      "mcp.tool.retry",
    );
    await new Promise((resolve) => setTimeout(resolve, input.retryDelayMs * attempt));
  }
}

function resolveInt(value: string | undefined, fallback: number, min: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.trunc(parsed));
}

function resolveBool(value: string | undefined, fallback: boolean): boolean {
  if (value == null) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}
