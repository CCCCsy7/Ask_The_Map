import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import pino, { type Logger } from "pino";
import type { ImageContent } from "@mariozechner/pi-ai";

import {
  WhatsAppWebClient,
  type IncomingMessage,
  type OutboundGroupEvent,
} from "./channels/whatsapp-web/client";
import { loadEnv } from "./env";
import { createDedupeCache } from "./infra/dedupe";
import { createInboundDebouncer } from "./infra/inbound-debounce";
import { AskTheMapAgentPool } from "./modules/system-platform/llm/pi-agent";
import { runAskTheMapWithMcp } from "./modules/system-platform/llm/run-with-mcp";
import { formatChatTranscriptForLlm } from "./modules/system-platform/llm/chat-protocol";
import { createMcpRegistry } from "./modules/system-platform/mcp/registry";
import { BackgroundQueue } from "./queue/background-queue";

const env = loadEnv();
const logger = pino({ level: env.logLevel });

const gatewayCwd = process.cwd();
const agentDir = path.resolve(gatewayCwd, ".data/pi-agent");
const skillsDir = path.resolve(gatewayCwd, "skills");

await fs.mkdir(agentDir, { recursive: true });

const mcp = createMcpRegistry({
  googleMapsApiKey: env.googleMapsApiKey,
  googleMapsApiUrl: env.googleMapsApiUrl,
  googleRoutesApiUrl: env.googleRoutesApiUrl,
  mapboxAccessToken: env.mapboxAccessToken,
  mapboxApiUrl: env.mapboxApiUrl,
  logger,
});

const agentPool = await AskTheMapAgentPool.create({
  cwd: gatewayCwd,
  agentDir,
  skillsDir,
  logger,
  geminiApiUrl: env.geminiApiUrl,
  geminiModel: env.geminiModel,
});

const whatsapp = new WhatsAppWebClient({
  authDir: env.whatsappAuthDir,
  logger,
});

const recentInboundMessages = createDedupeCache({
  ttlMs: 20 * 60_000,
  maxSize: 5000,
});

const gatewaySwitch = createChatGatewaySwitch();

const queue = new BackgroundQueue<IncomingMessage>(
  async (job) => {
    logger.info(
      { chatId: job.chatId, senderId: job.senderId, messageId: job.messageId },
      "job.start",
    );

    const command = parseInboundCommand(job.text);
    if (command) {
      const handled = await handleInboundCommand({
        command,
        job,
        agentPool,
        whatsapp,
        logger,
        gatewaySwitch,
      });
      if (handled) return;
    }

    if (!gatewaySwitch.isEnabled(job.chatId)) {
      logger.info(
        { chatId: job.chatId, senderId: job.senderId, messageId: job.messageId },
        "job.skipped.gateway_disabled",
      );
      return;
    }

    const wrappedUserText = formatChatTranscriptForLlm([
      {
        groupId: job.chatId,
        msgId: job.messageId,
        timestamp: job.timestamp,
        senderId: job.senderId,
        senderName: job.senderName,
        senderType: job.kind === "system" ? "system" : "human",
        text: job.text,
      },
    ]);

    const userImages = toImageContents(job.media);

    const replyText = await runAskTheMapWithMcp({
      agentPool,
      mcp,
      chatId: job.chatId,
      userText: wrappedUserText,
      userImages,
      logger,
    });
    const outboundText = formatReplyForWhatsApp(replyText);
    await whatsapp.sendText(job.chatId, outboundText);

    logger.info(
      { chatId: job.chatId, messageId: job.messageId },
      "job.complete",
    );
  },
  {
    concurrency: 1,
    onError: (err) => logger.error({ err }, "job.error"),
  },
);

const debouncer = createInboundDebouncer<IncomingMessage>({
  debounceMs: env.inboundDebounceMs,
  buildKey: (msg) => {
    const senderKey = msg.senderId;
    if (!senderKey) return null;
    return `${msg.chatId}:${senderKey}`;
  },
  shouldDebounce: (msg) => msg.kind === "text",
  onFlush: async (items) => {
    const last = items.at(-1);
    if (!last) return;
    if (
      items.length === 1 ||
      items.some((item) => item.kind !== "text" || (item.media && item.media.length > 0))
    ) {
      for (const item of items) queue.enqueue(item);
      return;
    }

    const combined: IncomingMessage = { ...last, text: items.map((i) => i.text).join("\n") };
    queue.enqueue(combined);
  },
  onError: (err, items) => {
    const last = items.at(-1);
    logger.error(
      { err, chatId: last?.chatId, messageId: last?.messageId },
      "debounce.error",
    );
  },
});

void whatsapp.start((msg) => {
  if (msg.kind === "system") {
    logger.info(
      { chatId: msg.chatId, senderId: msg.senderId, messageId: msg.messageId },
      "wa.ignored.system",
    );
    return;
  }

  logger.info({ chatId: msg.chatId, senderId: msg.senderId, messageId: msg.messageId }, "wa.incoming");

  const dedupeKey = `${msg.chatId}:${msg.messageId}`;
  if (recentInboundMessages.check(dedupeKey)) {
    logger.info({ chatId: msg.chatId, messageId: msg.messageId }, "wa.deduped");
    return;
  }

  const task = Promise.resolve(debouncer.enqueue(msg));
  void task.catch((err) =>
    logger.error({ err, chatId: msg.chatId, messageId: msg.messageId }, "wa.enqueue.error"),
  );
});

const app = express();

app.get("/", (_req, res) => {
  res
    .type("html")
    .send(
      `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>AskTheMap</title></head><body style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial; padding: 24px;"><h1 style="margin:0 0 8px 0;">AskTheMap</h1><p style="margin:0; color:#555;">Gateway is running. Chat happens in WhatsApp.</p></body></html>`,
    );
});

app.get("/healthz", (_req, res) => {
  res.json({
    ok: true,
    whatsapp: { connected: whatsapp.isConnected() },
    queue: { size: queue.size() },
    gateway: { disabledChats: gatewaySwitch.disabledCount() },
    agent: { sessions: agentPool.sessionCount() },
    tools: {
      googleMaps: { enabled: Boolean(env.googleMapsApiKey) },
      mapbox: { enabled: Boolean(env.mapboxAccessToken) },
    },
    llm: { provider: "google", model: env.geminiModel, apiUrlOverridden: Boolean(env.geminiApiUrl) },
  });
});

app.listen(env.port, () => {
  logger.info({ port: env.port }, "gateway.listening");
});

type InboundCommand =
  | { type: "gateway_help" }
  | { type: "gateway_start" }
  | { type: "gateway_stop" }
  | { type: "gateway_status" }
  | { type: "reset_session" }
  | { type: "event_help" }
  | { type: "create_group_event"; event: OutboundGroupEvent };

async function handleInboundCommand(input: {
  command: InboundCommand;
  job: IncomingMessage;
  agentPool: AskTheMapAgentPool;
  whatsapp: WhatsAppWebClient;
  logger: Logger;
  gatewaySwitch: ChatGatewaySwitch;
}): Promise<boolean> {
  const { command, job, agentPool, whatsapp, logger, gatewaySwitch } = input;

  if (command.type === "gateway_help") {
    await whatsapp.sendText(job.chatId, gatewayCommandHelpText());
    logger.info({ chatId: job.chatId }, "job.command.gateway_help");
    return true;
  }

  if (command.type === "gateway_start") {
    const changed = gatewaySwitch.setEnabled(job.chatId, true);
    const text = changed
      ? "✅ Bot enabled. Auto-replies are now active in this chat."
      : "ℹ️ Bot is already enabled.";
    await whatsapp.sendText(job.chatId, text);
    logger.info({ chatId: job.chatId, changed }, "job.command.gateway_start");
    return true;
  }

  if (command.type === "gateway_stop") {
    const changed = gatewaySwitch.setEnabled(job.chatId, false);
    const text = changed
      ? "🛑 Bot disabled. Auto-replies are paused in this chat.\nSend /bot on to resume."
      : "ℹ️ Bot is already disabled.\nSend /bot on to resume.";
    await whatsapp.sendText(job.chatId, text);
    logger.info({ chatId: job.chatId, changed }, "job.command.gateway_stop");
    return true;
  }

  if (command.type === "gateway_status") {
    const enabled = gatewaySwitch.isEnabled(job.chatId);
    const text = enabled
      ? "🟢 Bot status: enabled (auto-reply is on)"
      : "🔴 Bot status: disabled (auto-reply is off)\nSend /bot on to resume.";
    await whatsapp.sendText(job.chatId, text);
    logger.info({ chatId: job.chatId, enabled }, "job.command.gateway_status");
    return true;
  }

  if (command.type === "reset_session") {
    const hadSession = await agentPool.resetSession(job.chatId);
    const reply = hadSession
      ? "✅ Conversation context cleared. Let's start fresh."
      : "✅ This session is already new.";
    await whatsapp.sendText(job.chatId, reply);
    logger.info({ chatId: job.chatId, hadSession }, "job.command.reset_session");
    return true;
  }

  if (command.type === "event_help") {
    await whatsapp.sendText(job.chatId, groupEventHelpText());
    logger.info({ chatId: job.chatId }, "job.command.event_help");
    return true;
  }

  if (!isGroupChatId(job.chatId)) {
    await whatsapp.sendText(
      job.chatId,
      '❌ Group events can only be created in group chats. In the target group, say "create group event ...".',
    );
    logger.info({ chatId: job.chatId }, "job.command.event_not_group");
    return true;
  }

  try {
    await whatsapp.sendGroupEvent(job.chatId, command.event);
    await whatsapp.sendText(job.chatId, formatGroupEventCreatedMessage(command.event));
    logger.info(
      {
        chatId: job.chatId,
        start: command.event.startDate.toISOString(),
        end: command.event.endDate?.toISOString(),
      },
      "job.command.event_created",
    );
  } catch (err) {
    logger.error({ err, chatId: job.chatId }, "job.command.event_create_failed");
    await whatsapp.sendText(job.chatId, "❌ Failed to create the group event. Please try again later.");
  }
  return true;
}

function parseInboundCommand(text: string): InboundCommand | null {
  const trimmed = text.trim();
  const normalized = trimmed.toLowerCase();

  if (normalized === "/on") return { type: "gateway_start" };
  if (normalized === "/off") return { type: "gateway_stop" };

  const botMatch = trimmed.match(/^\/(?:bot|robot|机器人)(?:\s+(.+))?$/i);
  if (botMatch) {
    const actionRaw = botMatch[1]?.trim().split(/\s+/)[0];
    const action = actionRaw?.toLowerCase();

    if (!action || action === "help" || action === "h" || actionRaw === "帮助") {
      return { type: "gateway_help" };
    }
    if (
      action === "on" ||
      action === "start" ||
      action === "enable" ||
      actionRaw === "开" ||
      actionRaw === "开启" ||
      actionRaw === "启动"
    ) {
      return { type: "gateway_start" };
    }
    if (
      action === "off" ||
      action === "stop" ||
      action === "disable" ||
      action === "pause" ||
      actionRaw === "关" ||
      actionRaw === "关闭" ||
      actionRaw === "停止"
    ) {
      return { type: "gateway_stop" };
    }
    if (action === "status" || action === "state" || actionRaw === "状态") {
      return { type: "gateway_status" };
    }
    return { type: "gateway_help" };
  }

  const gatewayMatch = trimmed.match(/^\/gateway(?:\s+(.+))?$/i);
  if (gatewayMatch) {
    const action = gatewayMatch[1]?.trim().split(/\s+/)[0]?.toLowerCase();
    if (!action || action === "help" || action === "h") return { type: "gateway_help" };
    if (action === "start" || action === "on" || action === "enable") {
      return { type: "gateway_start" };
    }
    if (action === "stop" || action === "off" || action === "disable" || action === "pause") {
      return { type: "gateway_stop" };
    }
    if (action === "status" || action === "state") return { type: "gateway_status" };
    return { type: "gateway_help" };
  }

  if (normalized === "/new" || normalized === "/reset") {
    return { type: "reset_session" };
  }

  if (/^\/event(?:\s|$)/i.test(trimmed)) {
    const args = trimmed.slice("/event".length).trim();
    if (!args) return { type: "event_help" };

    const event = parseGroupEventCommandArgs(args);
    if (!event) return { type: "event_help" };
    return { type: "create_group_event", event };
  }

  const naturalEvent = parseNaturalGroupEventCommand(trimmed);
  if (naturalEvent === "help") return { type: "event_help" };
  if (naturalEvent) return { type: "create_group_event", event: naturalEvent };

  return null;
}

function parseNaturalGroupEventCommand(text: string): OutboundGroupEvent | "help" | null {
  if (!looksLikeGroupEventCreateIntent(text)) return null;

  const payload = stripEventCreatePreamble(text);
  if (!payload) return "help";

  const structuredEvent = parseGroupEventCommandArgs(payload);
  if (structuredEvent) return structuredEvent;

  const fieldBasedEvent = parseGroupEventFieldsText(payload);
  if (fieldBasedEvent) return fieldBasedEvent;

  const sentenceEvent = parseGroupEventFromSentence(payload);
  if (sentenceEvent) return sentenceEvent;

  return "help";
}

function containsDateTimeHint(text: string): boolean {
  return (
    /(?:今天|今日|今晚|今早|今晨|明天|明晚|明早|后天|大后天|周[一二三四五六日天]|星期[一二三四五六日天])/i.test(
      text,
    ) ||
    /\d{4}[/-]\d{1,2}[/-]\d{1,2}/.test(text) ||
    /\d{1,2}月\d{1,2}日/.test(text) ||
    /\d{1,2}[/-]\d{1,2}/.test(text) ||
    /\d{1,2}(?:[:：]\d{2})/.test(text) ||
    /\d{1,2}点(?:半|\d{1,2}分?)?/.test(text)
  );
}

function looksLikeGroupEventCreateIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^\/\w+/.test(trimmed)) return false;

  const hasCreateVerb =
    /(?:创建|新建|建立|发起|安排|组织|搞个|来个|建个|定个|约个|开个)\s*(?:群)?(?:活动|event)?/i.test(
      trimmed,
    );
  const hasEventWord = /(?:群活动|活动|event|日程|行程|聚会|会议|饭局|约饭|局)/i.test(trimmed);
  const hasDateTimeHint = containsDateTimeHint(trimmed);
  const hasFieldHint =
    /(名称|主题|标题|name|开始|开始时间|start|结束|结束时间|end|描述|备注|说明|description|desc)\s*(?:[:：=]|是)/i.test(
      trimmed,
    );

  if (hasCreateVerb && hasEventWord) return true;
  if (hasCreateVerb && hasDateTimeHint) return true;
  if (hasFieldHint && (hasCreateVerb || hasEventWord)) return true;

  if (/^(?:创建|新建|发起|安排)\s*(?:群)?(?:活动|event)\b/i.test(trimmed)) return true;

  return false;
}

function stripEventCreatePreamble(text: string): string {
  let output = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const next1 = output.replace(
      /^(?:请|麻烦|帮我|请帮我|麻烦你|可以|能不能|我想|我要|直接|在群里|群里|机器人|bot|小助手)\s*/i,
      "",
    );
    if (next1 !== output) {
      output = next1.trim();
      changed = true;
    }

    const next2 = output.replace(
      /^(?:再)?\s*(?:帮我|请|麻烦)?\s*(?:创建|新建|建立|发起|安排|组织|搞个|来个|建个|定个|约个|开个)\s*(?:一个|个)?\s*(?:群)?(?:活动|event)?\s*/i,
      "",
    );
    if (next2 !== output) {
      output = next2.trim();
      changed = true;
    }
  }
  return output.replace(/^[：:\s，,；;。.!！?？\-—]+/, "").trim();
}

type GroupEventFieldKey = "name" | "start" | "end" | "description";

function parseGroupEventFieldsText(rawText: string): OutboundGroupEvent | null {
  const fieldPattern =
    /(活动名称|活动名|名称|主题|标题|name|开始时间|开始|时间|start|结束时间|结束|截止|end|描述|备注|说明|description|desc)\s*(?:[:：=]|是)\s*/gi;
  const matches = Array.from(rawText.matchAll(fieldPattern));
  if (matches.length === 0) return null;

  const fields: Partial<Record<GroupEventFieldKey, string>> = {};
  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index];
    const label = current[1];
    const field = normalizeGroupEventFieldLabel(label);
    if (!field) continue;
    if (fields[field]) continue;

    const valueStart = (current.index ?? 0) + current[0].length;
    const next = matches[index + 1];
    const valueEnd = next?.index ?? rawText.length;
    const value = rawText
      .slice(valueStart, valueEnd)
      .trim()
      .replace(/^[|，,；;。]+/, "")
      .replace(/[|，,；;。]+$/, "")
      .trim();
    if (!value) continue;
    fields[field] = value;
  }

  const name = resolveNonEmptyString(fields.name) ?? "Group Event";
  const startRaw = resolveNonEmptyString(fields.start);
  if (!startRaw) return null;

  const startDate = parseDateTimeInput(startRaw);
  if (!startDate) return null;

  let endDate: Date | undefined;
  const endRaw = resolveNonEmptyString(fields.end);
  if (endRaw) {
    const parsedEnd = parseDateTimeInput(endRaw, startDate);
    if (!parsedEnd) return null;
    if (parsedEnd.getTime() <= startDate.getTime()) return null;
    endDate = parsedEnd;
  }

  const description = resolveNonEmptyString(fields.description);
  return { name, startDate, endDate, description };
}

function normalizeGroupEventFieldLabel(label: string): GroupEventFieldKey | null {
  const normalized = label.trim().toLowerCase();
  if (
    normalized === "活动名称" ||
    normalized === "活动名" ||
    normalized === "名称" ||
    normalized === "主题" ||
    normalized === "标题" ||
    normalized === "name"
  ) {
    return "name";
  }
  if (
    normalized === "开始时间" ||
    normalized === "开始" ||
    normalized === "时间" ||
    normalized === "start"
  ) {
    return "start";
  }
  if (normalized === "结束时间" || normalized === "结束" || normalized === "截止" || normalized === "end") {
    return "end";
  }
  if (
    normalized === "描述" ||
    normalized === "备注" ||
    normalized === "说明" ||
    normalized === "description" ||
    normalized === "desc"
  ) {
    return "description";
  }
  return null;
}

type DateTimeCandidate = {
  raw: string;
  index: number;
  date: Date;
};

function parseGroupEventFromSentence(rawText: string): OutboundGroupEvent | null {
  let text = rawText.trim();
  if (!text) return null;

  let description: string | undefined;
  const descriptionMatch = text.match(/(?:描述|备注|说明|description|desc)\s*[:：]\s*(.+)$/i);
  if (descriptionMatch) {
    description = resolveNonEmptyString(descriptionMatch[1]);
    text = text.slice(0, descriptionMatch.index).trim();
  }

  const candidates = extractDateTimeCandidates(text);
  if (candidates.length === 0) return null;

  const startCandidate = candidates[0];
  const startDate = new Date(startCandidate.date);

  let endDate: Date | undefined;
  let endConsumedText = "";
  if (candidates.length >= 2) {
    const second = candidates[1];
    const between = text.slice(startCandidate.index + startCandidate.raw.length, second.index);
    if (/(?:到|至|~|～|-|—|结束|end)/i.test(between)) {
      if (second.date.getTime() <= startDate.getTime()) return null;
      endDate = new Date(second.date);
      endConsumedText = `${between}${second.raw}`;
    }
  }

  if (!endDate) {
    const tail = text.slice(startCandidate.index + startCandidate.raw.length);
    const endTimeMatch = tail.match(
      /(?:到|至|~|～|-|—|结束(?:时间)?[:：]?|end[:：]?)\s*([0-9]{1,2}(?:[:：][0-9]{2})|[0-9]{1,2}点(?:半|[0-9]{1,2}分?)?)/i,
    );
    if (endTimeMatch) {
      const parsedEnd = parseDateTimeInput(endTimeMatch[1], startDate);
      if (parsedEnd) {
        if (looksLikeTimeOnlyInput(endTimeMatch[1]) && parsedEnd.getTime() <= startDate.getTime()) {
          parsedEnd.setDate(parsedEnd.getDate() + 1);
        }
        if (parsedEnd.getTime() <= startDate.getTime()) return null;
        endDate = parsedEnd;
        endConsumedText = endTimeMatch[0];
      }
    }
  }

  const quotedName = resolveNonEmptyString(text.match(/[“"']([^“”"']{1,80})[”"']/)?.[1]);
  let name = quotedName;
  if (!name) {
    let nameText = text;
    nameText =
      nameText.slice(0, startCandidate.index) + nameText.slice(startCandidate.index + startCandidate.raw.length);
    if (endConsumedText) nameText = nameText.replace(endConsumedText, " ");
    nameText = nameText
      .replace(
        /(?:创建|新建|建立|发起|安排|组织|搞个|来个|帮我|请|麻烦|一下|一个|个|群|活动|event|在群里|群里)/gi,
        " ",
      )
      .replace(/[，,。；;:：!！?？]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    name = resolveNonEmptyString(nameText) ?? "Group Event";
  }

  return { name, startDate, endDate, description };
}

function extractDateTimeCandidates(text: string): DateTimeCandidate[] {
  const patterns = [
    /\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?/g,
    /\d{1,2}月\d{1,2}日?(?:\s*(?:凌晨|早上|上午|中午|下午|晚上|今晚|傍晚)?\s*\d{1,2}(?:(?:[:：]\d{2})|点(?:半|\d{1,2}分?)?)?)?/g,
    /\d{4}年\d{1,2}月\d{1,2}日?(?:\s*(?:凌晨|早上|上午|中午|下午|晚上|今晚|傍晚)?\s*\d{1,2}(?:(?:[:：]\d{2})|点(?:半|\d{1,2}分?)?)?)?/g,
    /(今天|今日|明天|后天|大后天|今晚|今早|今晨|明晚|明早)(?:\s*(?:凌晨|早上|上午|中午|下午|晚上|今晚|傍晚))?(?:\s*\d{1,2}(?:(?:[:：]\d{2})|点(?:半|\d{1,2}分?)?)?)?/g,
    /(?:本周|这周|下周)?\s*(?:周|星期)[一二三四五六日天](?:\s*(?:凌晨|早上|上午|中午|下午|晚上|今晚|傍晚))?(?:\s*\d{1,2}(?:(?:[:：]\d{2})|点(?:半|\d{1,2}分?)?)?)?/g,
    /\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?/g,
  ];

  const roughCandidates: DateTimeCandidate[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const raw = match[0]?.trim();
      const index = match.index ?? -1;
      if (!raw || index < 0) continue;
      const date = parseDateTimeInput(raw);
      if (!date) continue;
      roughCandidates.push({ raw, index, date });
    }
  }

  roughCandidates.sort((left, right) => left.index - right.index || right.raw.length - left.raw.length);

  const deduped: DateTimeCandidate[] = [];
  for (const candidate of roughCandidates) {
    const overlaps = deduped.some((picked) => {
      const pickedEnd = picked.index + picked.raw.length;
      const candidateEnd = candidate.index + candidate.raw.length;
      return candidate.index < pickedEnd && picked.index < candidateEnd;
    });
    if (!overlaps) deduped.push(candidate);
  }

  deduped.sort((left, right) => left.index - right.index);
  return deduped;
}

function looksLikeTimeOnlyInput(value: string): boolean {
  const trimmed = value.trim();
  if (/^\d{1,2}(?:[:：]\d{2})$/.test(trimmed)) return true;
  if (/^\d{1,2}点(?:半|\d{1,2}分?)?$/.test(trimmed)) return true;
  return false;
}

function parseGroupEventCommandArgs(rawArgs: string): OutboundGroupEvent | null {
  const normalizedArgs = rawArgs.replaceAll("｜", "|");

  // JSON mode:
  // /event {"name":"晚饭","start":"2026-02-08 19:30","end":"2026-02-08 21:00","description":"火锅局"}
  if (normalizedArgs.startsWith("{")) {
    try {
      const parsed = JSON.parse(normalizedArgs) as Record<string, unknown>;
      const name = resolveNonEmptyString(parsed.name) ?? resolveNonEmptyString(parsed.title);
      const startRaw =
        resolveNonEmptyString(parsed.start) ??
        resolveNonEmptyString(parsed.startTime) ??
        resolveNonEmptyString(parsed.start_at);
      const endRaw =
        resolveNonEmptyString(parsed.end) ??
        resolveNonEmptyString(parsed.endTime) ??
        resolveNonEmptyString(parsed.end_at);
      const description =
        resolveNonEmptyString(parsed.description) ?? resolveNonEmptyString(parsed.desc);

      if (!name || !startRaw) return null;
      const startDate = parseDateTimeInput(startRaw);
      if (!startDate) return null;

      let endDate: Date | undefined;
      if (endRaw) {
        const parsedEnd = parseDateTimeInput(endRaw, startDate);
        if (!parsedEnd) return null;
        if (looksLikeTimeOnlyInput(endRaw) && parsedEnd.getTime() <= startDate.getTime()) {
          parsedEnd.setDate(parsedEnd.getDate() + 1);
        }
        endDate = parsedEnd;
      }
      if (endDate && endDate.getTime() <= startDate.getTime()) return null;

      return { name, startDate, endDate, description };
    } catch {
      return null;
    }
  }

  // Pipe mode:
  // /event 名称 | 2026-02-08 19:30 | 2026-02-08 21:00 | 描述
  const parts = normalizedArgs.split("|").map((part) => part.trim());
  if (parts.length < 2) return null;

  const name = resolveNonEmptyString(parts[0]);
  const startRaw = resolveNonEmptyString(parts[1]);
  const endRaw = resolveNonEmptyString(parts[2]);
  const description = resolveNonEmptyString(parts[3]);
  if (!name || !startRaw) return null;

  const startDate = parseDateTimeInput(startRaw);
  if (!startDate) return null;

  let endDate: Date | undefined;
  if (endRaw) {
    const parsedEnd = parseDateTimeInput(endRaw, startDate);
    if (!parsedEnd) return null;
    if (looksLikeTimeOnlyInput(endRaw) && parsedEnd.getTime() <= startDate.getTime()) {
      parsedEnd.setDate(parsedEnd.getDate() + 1);
    }
    endDate = parsedEnd;
  }
  if (endDate && endDate.getTime() <= startDate.getTime()) return null;

  return { name, startDate, endDate, description };
}

function parseDateTimeInput(value: string, baseDate?: Date): Date | null {
  const trimmed = value
    .trim()
    .replace(/^["'“”‘’\s]+/, "")
    .replace(/["'“”‘’\s]+$/, "")
    .replace(/^[，,；;。]+/, "")
    .replace(/[，,；;。]+$/, "");
  if (!trimmed) return null;

  const normalized = trimmed.replace(/：/g, ":").replace(/\s+/g, " ");

  const localDateTime = normalized.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (localDateTime) {
    const [, year, month, day, hour = "0", minute = "0", second = "0"] = localDateTime;
    return buildLocalDate(
      Number(year),
      Number(month),
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
  }

  const chineseDateTime = normalized.match(
    /^(\d{4})年(\d{1,2})月(\d{1,2})日?(?:\s*(凌晨|早上|上午|中午|下午|晚上|今晚|傍晚)?\s*(\d{1,2}(?::\d{2})?|(\d{1,2}点(?:半|\d{1,2}分?)?))?)?$/,
  );
  if (chineseDateTime) {
    const [, year, month, day, meridiem, timeTokenA, timeTokenB] = chineseDateTime;
    const timeToken = (timeTokenA ?? timeTokenB)?.trim();
    let hour = 0;
    let minute = 0;
    let second = 0;
    if (timeToken) {
      const clock = parseClockText(timeToken, meridiem);
      if (!clock) return null;
      hour = clock.hour;
      minute = clock.minute;
      second = clock.second;
    } else if (meridiem) {
      return null;
    }
    return buildLocalDate(Number(year), Number(month), Number(day), hour, minute, second);
  }

  const chineseMonthDayDateTime = parseChineseMonthDayDateTimeInput(normalized, baseDate);
  if (chineseMonthDayDateTime) return chineseMonthDayDateTime;

  const weekdayDateTime = parseWeekdayDateTimeInput(normalized, baseDate);
  if (weekdayDateTime) return weekdayDateTime;

  const monthDayDateTime = normalized.match(
    /^(\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (monthDayDateTime) {
    const [, month, day, hour = "0", minute = "0", second = "0"] = monthDayDateTime;
    const base = baseDate ?? new Date();
    return buildLocalDate(
      base.getFullYear(),
      Number(month),
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
  }

  const relativeDateTime = parseRelativeDateTimeInput(normalized, baseDate);
  if (relativeDateTime) return relativeDateTime;

  const timeOnlyDateTime = parseTimeOnlyDateTimeInput(normalized, baseDate);
  if (timeOnlyDateTime) return timeOnlyDateTime;

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

function buildLocalDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): Date | null {
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (Number.isNaN(date.getTime())) return null;
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }
  return date;
}

function parseChineseMonthDayDateTimeInput(value: string, baseDate?: Date): Date | null {
  const chineseMonthDay = value.match(
    /^(\d{1,2})月(\d{1,2})日?(?:\s*(凌晨|早上|上午|中午|下午|晚上|今晚|傍晚)?\s*(\d{1,2}(?::\d{2})?|\d{1,2}点(?:半|\d{1,2}分?)?)?)?$/,
  );
  if (!chineseMonthDay) return null;

  const [, month, day, meridiem, timeToken] = chineseMonthDay;
  if (!timeToken) return null;
  const clock = parseClockText(timeToken, meridiem);
  if (!clock) return null;

  const anchor = baseDate ? new Date(baseDate) : new Date();
  const date = buildLocalDate(
    anchor.getFullYear(),
    Number(month),
    Number(day),
    clock.hour,
    clock.minute,
    clock.second,
  );
  if (!date) return null;

  if (!baseDate && date.getTime() < Date.now() - 60_000) {
    const rolled = buildLocalDate(
      anchor.getFullYear() + 1,
      Number(month),
      Number(day),
      clock.hour,
      clock.minute,
      clock.second,
    );
    if (rolled) return rolled;
  }

  return date;
}

function parseWeekdayDateTimeInput(value: string, baseDate?: Date): Date | null {
  const weekdayMatch = value.match(
    /^(本周|这周|下周)?\s*(?:周|星期)([一二三四五六日天])\s*(凌晨|早上|上午|中午|下午|晚上|今晚|傍晚)?\s*(\d{1,2}(?::\d{2})?|\d{1,2}点(?:半|\d{1,2}分?)?)?$/,
  );
  if (!weekdayMatch) return null;

  const [, weekPrefix, weekdayWord, meridiem, timeToken] = weekdayMatch;
  if (!timeToken) return null;
  const clock = parseClockText(timeToken, meridiem);
  if (!clock) return null;

  const targetWeekday: Record<string, number> = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    日: 0,
    天: 0,
  };
  const target = targetWeekday[weekdayWord];
  if (target === undefined) return null;

  const now = baseDate ? new Date(baseDate) : new Date();
  const date = new Date(now);
  date.setHours(clock.hour, clock.minute, clock.second, 0);

  const currentWeekday = date.getDay();
  let offset = (target - currentWeekday + 7) % 7;
  if (weekPrefix === "下周") offset += 7;
  if (!weekPrefix && offset === 0 && date.getTime() <= now.getTime()) offset = 7;

  date.setDate(date.getDate() + offset);
  return date;
}

function parseRelativeDateTimeInput(value: string, baseDate?: Date): Date | null {
  const relativeMatch = value.match(
    /^(今天|今日|明天|后天|大后天|今晚|今早|今晨|明晚|明早)\s*(凌晨|早上|上午|中午|下午|晚上|今晚|傍晚)?\s*(\d{1,2}(?:[:：]\d{2})?|\d{1,2}点(?:半|\d{1,2}分?)?)?$/,
  );
  if (!relativeMatch) return null;

  const [, dayWord, meridiem, timeToken] = relativeMatch;
  if (!timeToken) return null;

  const dayOffsetMap: Record<string, number> = {
    今天: 0,
    今日: 0,
    明天: 1,
    后天: 2,
    大后天: 3,
    今晚: 0,
    今早: 0,
    今晨: 0,
    明晚: 1,
    明早: 1,
  };
  const dayOffset = dayOffsetMap[dayWord];
  if (dayOffset === undefined) return null;

  const impliedMeridiemMap: Record<string, string | undefined> = {
    今晚: "晚上",
    明晚: "晚上",
    今早: "早上",
    今晨: "早上",
    明早: "早上",
  };
  const impliedMeridiem = impliedMeridiemMap[dayWord];

  const clock = parseClockText(timeToken, meridiem ?? impliedMeridiem);
  if (!clock) return null;

  const base = baseDate ? new Date(baseDate) : new Date();
  const target = new Date(base);
  target.setHours(0, 0, 0, 0);
  target.setDate(target.getDate() + dayOffset);
  target.setHours(clock.hour, clock.minute, clock.second, 0);
  return target;
}

function parseTimeOnlyDateTimeInput(value: string, baseDate?: Date): Date | null {
  if (!baseDate) return null;
  const clock = parseClockText(value);
  if (!clock) return null;
  const date = new Date(baseDate);
  date.setHours(clock.hour, clock.minute, clock.second, 0);
  return date;
}

function parseClockText(
  value: string,
  meridiemHint?: string,
): { hour: number; minute: number; second: number } | null {
  const trimmed = value.trim().replace(/：/g, ":");
  let hour: number;
  let minute = 0;
  let second = 0;

  const hhmmss = trimmed.match(/^(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (hhmmss) {
    hour = Number(hhmmss[1]);
    minute = hhmmss[2] ? Number(hhmmss[2]) : 0;
    second = hhmmss[3] ? Number(hhmmss[3]) : 0;
  } else {
    const chineseClock = trimmed.match(/^(\d{1,2})点(?:(半)|(\d{1,2})分?)?$/);
    if (!chineseClock) return null;
    hour = Number(chineseClock[1]);
    minute = chineseClock[2] ? 30 : chineseClock[3] ? Number(chineseClock[3]) : 0;
  }

  if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) return null;
  if (minute < 0 || minute > 59 || second < 0 || second > 59) return null;

  const meridiem = meridiemHint?.trim();
  if (meridiem === "下午" || meridiem === "晚上" || meridiem === "今晚" || meridiem === "傍晚") {
    if (hour >= 0 && hour < 12) hour += 12;
  } else if (meridiem === "中午") {
    if (hour >= 0 && hour <= 10) hour += 12;
  } else if (meridiem === "凌晨" || meridiem === "早上" || meridiem === "上午") {
    if (hour === 12) hour = 0;
  }

  if (hour < 0 || hour > 23) return null;
  return { hour, minute, second };
}

function groupEventHelpText(): string {
  return [
    "📅 You can create a group event by sending a single message in the group:",
    "",
    "Natural language examples (recommended):",
    "Create a group event Weekly Sync tomorrow 19:30 to 20:30 routine sync",
    "Help me create an event: Saturday 19:30 start, end 21:00",
    "Create event Name: Weekly Sync Start: 2026-02-10 19:30 End: 2026-02-10 20:30 Description: routine sync",
    "",
    "Legacy-compatible formats:",
    "Weekly Sync | 2026-02-10 19:30 | 2026-02-10 20:30 | routine sync",
    '/event {"name":"Weekly Sync","start":"2026-02-10 19:30","end":"2026-02-10 20:30","description":"routine sync"}',
    "/event Weekly Sync | 2026-02-10 19:30 | 2026-02-10 20:30 | routine sync",
    "",
    "Minimum required: event name + start time (supports relative date keywords + HH:mm).",
  ].join("\n");
}

function gatewayCommandHelpText(): string {
  return [
    "⚙️ Bot switch commands:",
    "",
    "Recommended:",
    "/bot on     - enable auto-reply in this chat",
    "/bot off    - disable auto-reply in this chat",
    "/bot status - check current status",
    "",
    "Short forms:",
    "/on  - enable",
    "/off - disable",
    "",
    "Legacy commands: /gateway start|stop|status",
  ].join("\n");
}

function formatGroupEventCreatedMessage(event: OutboundGroupEvent): string {
  const lines = [
    "✅ Group event created",
    `Name: ${event.name}`,
    `Start: ${event.startDate.toLocaleString()}`,
  ];
  if (event.endDate) lines.push(`End: ${event.endDate.toLocaleString()}`);
  if (event.description) lines.push(`Description: ${event.description}`);
  return lines.join("\n");
}

function isGroupChatId(chatId: string): boolean {
  return chatId.endsWith("@g.us");
}

function resolveNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

function toImageContents(media: IncomingMessage["media"]): ImageContent[] | undefined {
  if (!media || media.length === 0) return undefined;

  // Keep this conservative to avoid pushing huge payloads to the model by accident.
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

  const images: ImageContent[] = [];
  for (const item of media) {
    if (item.type !== "image") continue;
    if (!item.data || item.data.length === 0) continue;
    if (item.data.length > MAX_IMAGE_BYTES) continue;
    images.push({
      type: "image",
      mimeType: item.mimeType,
      data: item.data.toString("base64"),
    });
  }
  return images.length > 0 ? images : undefined;
}

function formatReplyForWhatsApp(text: string): string {
  const trimmed = text.trim();
  if (looksLikeJsonObject(trimmed)) return text;

  let output = text.replaceAll("\r\n", "\n");

  // Markdown image links: ![alt](url) -> [Image] alt url
  output = output.replace(
    /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g,
    (_match: string, alt: string, url: string) => {
      const normalizedAlt = alt.trim().replace(/\s+/g, " ");
      if (!normalizedAlt) return `[Image] ${url}`;
      return `[Image] ${normalizedAlt} ${url}`;
    },
  );

  // Markdown links: [text](url) -> text url
  output = output.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_match: string, label: string, url: string) => {
      const normalizedLabel = label.trim().replace(/\s+/g, " ");
      if (!normalizedLabel || normalizedLabel === url) return url;
      return `${normalizedLabel} ${url}`;
    },
  );

  // Autolink form: <https://example.com> -> https://example.com
  output = output.replace(/<((?:https?:\/\/)[^>\s]+)>/g, "$1");

  return output;
}

function looksLikeJsonObject(text: string): boolean {
  if (!text.startsWith("{") || !text.endsWith("}")) return false;
  try {
    const parsed = JSON.parse(text) as unknown;
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

type ChatGatewaySwitch = {
  isEnabled(chatId: string): boolean;
  setEnabled(chatId: string, enabled: boolean): boolean;
  disabledCount(): number;
};

function createChatGatewaySwitch(): ChatGatewaySwitch {
  const disabledChats = new Set<string>();

  return {
    isEnabled(chatId: string): boolean {
      return !disabledChats.has(chatId);
    },
    setEnabled(chatId: string, enabled: boolean): boolean {
      if (enabled) return disabledChats.delete(chatId);
      if (disabledChats.has(chatId)) return false;
      disabledChats.add(chatId);
      return true;
    },
    disabledCount(): number {
      return disabledChats.size;
    },
  };
}
