import fs from "node:fs/promises";
import path from "node:path";

import {
  DisconnectReason,
  type WAUrlInfo,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
  type WAMessage,
  type WAMessageContent,
  WAMessageStubType,
  type WASocket,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import { getLinkPreview } from "link-preview-js";
import type { Logger } from "pino";
import qrcode from "qrcode-terminal";
import { getWhatsAppProxyAgent } from "./proxy";

export type IncomingMedia = {
  type: "image";
  mimeType: string;
  data: Buffer;
};

export type IncomingMessageKind = "text" | "image" | "poll" | "event" | "system" | "unknown";

export type IncomingMessage = {
  messageId: string;
  chatId: string;
  senderId?: string;
  senderName?: string;
  timestamp: number;
  kind: IncomingMessageKind;
  text: string;
  media?: IncomingMedia[];
};

export type OutboundGroupEvent = {
  name: string;
  startDate: Date;
  endDate?: Date;
  description?: string;
};

export class WhatsAppWebClient {
  private sock: WASocket | null = null;
  private connected = false;
  private lastQr: string | null = null;
  private onMessageHandler: ((message: IncomingMessage) => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connectInFlight: Promise<void> | null = null;
  private socketGeneration = 0;

  constructor(
    private readonly options: {
      authDir: string;
      logger: Logger;
    },
  ) {}

  isConnected() {
    return this.connected;
  }

  async start(onMessage: (message: IncomingMessage) => void) {
    this.onMessageHandler = onMessage;
    await this.ensureAuthDir();
    try {
      await this.ensureConnected("startup");
    } catch (err) {
      this.options.logger.error({ err }, "WhatsApp initial connect failed; scheduling reconnect");
      this.scheduleReconnect();
    }
  }

  async sendText(chatId: string, text: string) {
    if (!this.sock) throw new Error("WhatsApp socket not ready");
    const options: SendMessageOptionsWithUrlInfo = {
      getUrlInfo: (urlText) => resolveUrlInfoWithTopLevelImport(urlText, this.options.logger),
    };
    await this.sock.sendMessage(chatId, { text }, options);
  }

  async sendGroupEvent(chatId: string, event: OutboundGroupEvent) {
    if (!this.sock) throw new Error("WhatsApp socket not ready");
    await this.sock.sendMessage(chatId, {
      event: {
        name: event.name,
        startDate: event.startDate,
        endDate: event.endDate,
        description: event.description,
      },
    });
  }

  private async ensureAuthDir() {
    const authDir = this.options.authDir;
    await fs.mkdir(authDir, { recursive: true });
    await fs.mkdir(path.join(authDir, "baileys-store"), { recursive: true }).catch(
      () => undefined,
    );
  }

  private async ensureConnected(trigger: "startup" | "reconnect") {
    if (this.connectInFlight) {
      await this.connectInFlight;
      return;
    }
    this.connectInFlight = this.connectOnce(trigger);
    try {
      await this.connectInFlight;
    } finally {
      this.connectInFlight = null;
    }
  }

  private async connectOnce(trigger: "startup" | "reconnect") {
    const onMessage = this.onMessageHandler;
    if (!onMessage) throw new Error("WhatsApp onMessage handler missing");

    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDir);
    const { version } = await fetchLatestBaileysVersion();
    const proxyAgent = getWhatsAppProxyAgent();
    const generation = this.socketGeneration + 1;
    this.socketGeneration = generation;

    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, this.options.logger),
      },
      version,
      logger: this.options.logger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      agent: proxyAgent,
      fetchAgent: proxyAgent,
      browser: ["AskTheMap", "gateway", "0.1.0"],
    });

    this.sock = sock;
    this.connected = false;
    this.options.logger.info(
      {
        trigger,
        attempt: this.reconnectAttempt + 1,
        viaProxy: Boolean(proxyAgent),
      },
      "WhatsApp connecting",
    );

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (update) => {
      if (generation !== this.socketGeneration) return;

      const { connection, lastDisconnect, qr } = update;
      if (qr && qr !== this.lastQr) {
        this.lastQr = qr;
        qrcode.generate(qr, { small: true });
        this.options.logger.info("WhatsApp QR updated; scan with Linked Devices.");
      }
      if (connection === "open") {
        this.clearReconnectTimer();
        this.reconnectAttempt = 0;
        this.connected = true;
        this.options.logger.info("WhatsApp Web connected");
      }

      if (connection === "close") {
        this.sock = null;
        this.connected = false;
        const statusCode =
          (lastDisconnect?.error as { output?: { statusCode?: number } })?.output
            ?.statusCode ??
          (lastDisconnect?.error as { status?: number })?.status;

        if (statusCode === DisconnectReason.loggedOut) {
          this.clearReconnectTimer();
          this.options.logger.error("WhatsApp logged out; delete auth dir and re-login");
        } else {
          this.options.logger.warn(
            { statusCode },
            "WhatsApp connection closed; scheduling reconnect",
          );
          this.scheduleReconnect();
        }
      }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (generation !== this.socketGeneration) return;
      if (type !== "notify") return;
      for (const msg of messages) {
        void (async () => {
          const incoming = await toIncomingMessage(msg, { sock, logger: this.options.logger });
          if (!incoming) return;
          onMessage(incoming);
        })().catch((err) => {
          this.options.logger.warn(
            { err, chatId: msg.key?.remoteJid, messageId: msg.key?.id },
            "wa.incoming.parse_failed",
          );
        });
      }
    });
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;

    const attempt = this.reconnectAttempt + 1;
    this.reconnectAttempt = attempt;
    const delayMs = computeReconnectDelayMs(attempt);
    this.options.logger.info({ attempt, delayMs }, "WhatsApp reconnect scheduled");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureConnected("reconnect").catch((err) => {
        this.options.logger.error({ err }, "WhatsApp reconnect attempt failed");
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer() {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}

type SendMessageOptionsWithUrlInfo = Parameters<WASocket["sendMessage"]>[2] & {
  getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>;
};

async function resolveUrlInfoWithTopLevelImport(
  urlText: string,
  logger: Logger,
): Promise<WAUrlInfo | undefined> {
  const normalized = resolveNonEmptyString(urlText);
  if (!normalized) return undefined;

  try {
    const preview = await getLinkPreview(normalized, {
      timeout: 3000,
      followRedirects: "follow",
    });
    const canonicalUrl = resolveNonEmptyString((preview as { url?: unknown }).url) ?? normalized;
    const title = resolveNonEmptyString((preview as { title?: unknown }).title) ?? canonicalUrl;
    const description = resolveNonEmptyString((preview as { description?: unknown }).description);

    return {
      "canonical-url": canonicalUrl,
      "matched-text": normalized,
      title,
      description,
    };
  } catch (err) {
    logger.warn({ err, text: normalized }, "wa.link_preview_failed");
    return undefined;
  }
}

async function toIncomingMessage(
  msg: WAMessage,
  ctx: { sock: WASocket; logger: Logger },
): Promise<IncomingMessage | null> {
  if (msg.key.fromMe) return null;

  const chatId = resolveNonEmptyString(msg.key.remoteJid);
  if (!chatId || chatId === "status@broadcast") return null;

  const messageId = msg.key.id;
  if (!messageId) return null;

  const timestamp = Number(msg.messageTimestamp ?? Date.now());
  const senderId = resolveNonEmptyString(msg.key.participant) ?? chatId;
  const senderName = resolveNonEmptyString((msg as { pushName?: unknown }).pushName);

  const stubText = isGroupJid(chatId) ? extractStubText(msg) : null;
  if (stubText) {
    return {
      messageId,
      chatId,
      senderId,
      senderName,
      timestamp,
      kind: "system",
      text: stubText,
    };
  }

  const content = msg.message;
  if (!content) return null;

  const extracted = await extractMessagePayload({ msg, content, ctx });
  if (!extracted) return null;

  return {
    messageId,
    chatId,
    senderId,
    senderName,
    timestamp,
    ...extracted,
  };
}

async function extractMessagePayload(input: {
  msg: WAMessage;
  content: WAMessageContent;
  ctx: { sock: WASocket; logger: Logger };
}): Promise<Pick<IncomingMessage, "kind" | "text" | "media"> | null> {
  const unwrapped = unwrapMessage(input.content);

  const pollText = extractPollText(unwrapped);
  if (pollText) return { kind: "poll", text: pollText, media: undefined };

  const eventText = extractEventText(unwrapped);
  if (eventText) return { kind: "event", text: eventText, media: undefined };

  const imageInfo = extractImageInfo(unwrapped);
  if (imageInfo) {
    const { caption, mimeType, fileLength } = imageInfo;
    const baseText = caption ? `【图片】${caption}` : "【图片】";
    const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

    if (fileLength != null && fileLength > MAX_IMAGE_BYTES) {
      return {
        kind: "image",
        text: `${baseText}（图片过大，未附加给模型；请压缩后重发）`,
        media: undefined,
      };
    }

    try {
      const buffer = await downloadMediaMessage(
        input.msg,
        "buffer",
        {},
        {
          logger: input.ctx.logger,
          reuploadRequest: input.ctx.sock.updateMediaMessage,
        },
      );

      if (buffer.length > MAX_IMAGE_BYTES) {
        return {
          kind: "image",
          text: `${baseText}（图片过大，未附加给模型；请压缩后重发）`,
          media: undefined,
        };
      }

      return {
        kind: "image",
        text: baseText,
        media: [
          {
            type: "image",
            mimeType: mimeType ?? "image/jpeg",
            data: buffer,
          },
        ],
      };
    } catch (err) {
      input.ctx.logger.warn(
        { err, chatId: input.msg.key.remoteJid, messageId: input.msg.key.id },
        "wa.image.download_failed",
      );
      return { kind: "image", text: `${baseText}（图片下载失败）`, media: undefined };
    }
  }

  const text = extractAnyTextFromUnwrapped(unwrapped);
  if (text) return { kind: "text", text, media: undefined };

  const placeholder = extractNonTextPlaceholder(unwrapped);
  if (placeholder) return { kind: "unknown", text: placeholder, media: undefined };

  return null;
}

function extractAnyTextFromUnwrapped(unwrapped: unknown): string | null {
  const conversation = (unwrapped as { conversation?: unknown }).conversation;
  if (typeof conversation === "string" && conversation.trim()) return conversation.trim();

  const extendedTextMessage = (unwrapped as { extendedTextMessage?: { text?: unknown } })
    .extendedTextMessage;
  if (typeof extendedTextMessage?.text === "string" && extendedTextMessage.text.trim()) {
    return extendedTextMessage.text.trim();
  }

  const imageCaption = (unwrapped as { imageMessage?: { caption?: unknown } }).imageMessage
    ?.caption;
  if (typeof imageCaption === "string" && imageCaption.trim()) return imageCaption.trim();

  const videoCaption = (unwrapped as { videoMessage?: { caption?: unknown } }).videoMessage
    ?.caption;
  if (typeof videoCaption === "string" && videoCaption.trim()) return videoCaption.trim();

  const documentCaption = (unwrapped as { documentMessage?: { caption?: unknown } })
    .documentMessage?.caption;
  if (typeof documentCaption === "string" && documentCaption.trim())
    return documentCaption.trim();

  const locationText = extractLocationText(unwrapped);
  if (locationText) return locationText;

  return null;
}

function extractLocationText(message: unknown): string | null {
  const locationMessage = (message as { locationMessage?: unknown }).locationMessage;
  const liveLocationMessage = (message as { liveLocationMessage?: unknown }).liveLocationMessage;

  const staticLocation = buildLocationText("Shared location", locationMessage);
  if (staticLocation) return staticLocation;

  const liveLocation = buildLocationText("Shared live location", liveLocationMessage);
  if (liveLocation) return liveLocation;

  return null;
}

function extractImageInfo(unwrapped: unknown): {
  caption?: string;
  mimeType?: string;
  fileLength?: number;
} | null {
  const img = (
    unwrapped as {
      imageMessage?: { caption?: unknown; mimetype?: unknown; fileLength?: unknown };
    }
  ).imageMessage;
  if (!img) return null;
  const caption = resolveNonEmptyString(img.caption);
  const mimeType = resolveNonEmptyString(img.mimetype) ?? undefined;
  const fileLength = resolveMaybeLongInt(img.fileLength);
  return { caption, mimeType, fileLength };
}

function resolveMaybeLongInt(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.max(0, Math.trunc(parsed));
  }
  if (!value || typeof value !== "object") return undefined;
  const maybeToNumber = (value as { toNumber?: unknown }).toNumber;
  if (typeof maybeToNumber === "function") {
    try {
      const n = maybeToNumber.call(value) as unknown;
      if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
      return Math.max(0, Math.trunc(n));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractNonTextPlaceholder(unwrapped: unknown): string | null {
  const video = (unwrapped as { videoMessage?: { caption?: unknown } }).videoMessage;
  if (video) {
    const caption = resolveNonEmptyString(video.caption);
    return caption ? `【视频】${caption}` : "【视频】";
  }

  const audio = (unwrapped as { audioMessage?: { seconds?: unknown; ptt?: unknown } })
    .audioMessage;
  if (audio) {
    const seconds =
      typeof audio.seconds === "number" && Number.isFinite(audio.seconds)
        ? Math.max(0, Math.trunc(audio.seconds))
        : null;
    const isPtt = audio.ptt === true;
    const label = isPtt ? "【语音】" : "【音频】";
    return seconds != null ? `${label}时长 ${seconds}s` : label;
  }

  const doc = (unwrapped as { documentMessage?: { fileName?: unknown; caption?: unknown } })
    .documentMessage;
  if (doc) {
    const fileName = resolveNonEmptyString(doc.fileName);
    const caption = resolveNonEmptyString(doc.caption);
    const suffix = fileName ? `：${fileName}` : "";
    const captionSuffix = caption ? `\n说明：${caption}` : "";
    return `【文件】${suffix}${captionSuffix}`.trim();
  }

  const sticker = (unwrapped as { stickerMessage?: unknown }).stickerMessage;
  if (sticker) return "【贴纸】";

  const contact = (unwrapped as { contactMessage?: { displayName?: unknown } }).contactMessage;
  if (contact) {
    const name = resolveNonEmptyString(contact.displayName);
    return name ? `【联系人】${name}` : "【联系人】";
  }

  return null;
}

function extractPollText(unwrapped: unknown): string | null {
  const poll =
    (unwrapped as { pollCreationMessage?: unknown }).pollCreationMessage ??
    (unwrapped as { pollCreationMessageV2?: unknown }).pollCreationMessageV2 ??
    (unwrapped as { pollCreationMessageV3?: unknown }).pollCreationMessageV3 ??
    (unwrapped as { pollCreationMessageV5?: unknown }).pollCreationMessageV5;
  if (poll) return formatPollCreationMessage(poll);

  const update = (unwrapped as { pollUpdateMessage?: unknown }).pollUpdateMessage;
  if (update) return formatPollUpdateMessage(update);

  return null;
}

function formatPollCreationMessage(poll: unknown): string {
  const p = poll as {
    name?: unknown;
    options?: Array<{ optionName?: unknown }>;
    selectableOptionsCount?: unknown;
    pollType?: unknown;
    pollContentType?: unknown;
  };

  const name = resolveNonEmptyString(p.name) ?? "（无标题）";
  const options = Array.isArray(p.options)
    ? p.options
        .map((o) => resolveNonEmptyString(o?.optionName))
        .filter((v): v is string => Boolean(v))
    : [];

  const selectable =
    typeof p.selectableOptionsCount === "number" && Number.isFinite(p.selectableOptionsCount)
      ? Math.max(0, Math.trunc(p.selectableOptionsCount))
      : null;

  const pollType =
    typeof p.pollType === "number" && Number.isFinite(p.pollType)
      ? p.pollType === 1
        ? "QUIZ"
        : "POLL"
      : null;

  const pollContentType =
    typeof p.pollContentType === "number" && Number.isFinite(p.pollContentType)
      ? p.pollContentType === 2
        ? "IMAGE"
        : p.pollContentType === 1
          ? "TEXT"
          : "UNKNOWN"
      : null;

  const lines: string[] = [];
  lines.push(`【投票】${name}`);
  if (options.length > 0) {
    lines.push("选项：");
    for (let i = 0; i < options.length; i += 1) {
      lines.push(`${i + 1}. ${options[i]}`);
    }
  }
  if (selectable != null) lines.push(`最多可选：${selectable}`);
  if (pollType) lines.push(`类型：${pollType}`);
  if (pollContentType) lines.push(`内容：${pollContentType}`);
  return lines.join("\n");
}

function formatPollUpdateMessage(update: unknown): string {
  const u = update as { pollCreationMessageKey?: { id?: unknown } };
  const pollId = resolveNonEmptyString(u.pollCreationMessageKey?.id);
  return pollId ? `【投票更新】关联投票：${pollId}` : "【投票更新】";
}

function extractEventText(unwrapped: unknown): string | null {
  const event = (unwrapped as { eventMessage?: unknown }).eventMessage;
  if (event) return formatEventMessage(event);

  const response = (unwrapped as { eventResponseMessage?: unknown }).eventResponseMessage;
  if (response) return formatEventResponseMessage(response);

  return null;
}

function formatEventMessage(event: unknown): string {
  const e = event as {
    isCanceled?: unknown;
    name?: unknown;
    description?: unknown;
    joinLink?: unknown;
    startTime?: unknown;
    endTime?: unknown;
    location?: unknown;
  };

  const lines: string[] = [];
  const name = resolveNonEmptyString(e.name) ?? "（未命名活动）";
  const canceled = e.isCanceled === true;
  lines.push(`【群活动】${name}${canceled ? "（已取消）" : ""}`);

  const description = resolveNonEmptyString(e.description);
  if (description) lines.push(`描述：${description}`);

  const start = formatUnixTimestamp(e.startTime);
  if (start) lines.push(`开始：${start}`);

  const end = formatUnixTimestamp(e.endTime);
  if (end) lines.push(`结束：${end}`);

  const joinLink = resolveNonEmptyString(e.joinLink);
  if (joinLink) lines.push(`链接：${joinLink}`);

  const locationText = buildLocationText("地点", e.location);
  if (locationText) lines.push(locationText);

  return lines.join("\n");
}

function formatEventResponseMessage(response: unknown): string {
  const r = response as { response?: unknown; extraGuestCount?: unknown };
  const responseType =
    typeof r.response === "number" && Number.isFinite(r.response) ? String(r.response) : null;
  const guests =
    typeof r.extraGuestCount === "number" && Number.isFinite(r.extraGuestCount)
      ? Math.max(0, Math.trunc(r.extraGuestCount))
      : null;

  const parts = ["【群活动回应】"];
  if (responseType) parts.push(`类型=${responseType}`);
  if (guests != null) parts.push(`额外来宾=${guests}`);
  return parts.join(" ");
}

function extractStubText(msg: WAMessage): string | null {
  if (!msg.messageStubType) return null;
  const stubType = msg.messageStubType;
  const name = WAMessageStubType[stubType];
  if (!name) return null;

  // Avoid spamming the LLM with every possible stub; only surface group/call/event-ish changes.
  if (!name.startsWith("GROUP_") && !name.startsWith("CALL_") && !name.startsWith("EVENT_")) {
    return null;
  }

  const params = Array.isArray(msg.messageStubParameters)
    ? msg.messageStubParameters.map((p) => String(p))
    : [];

  return formatStubMessage(stubType, name, params);
}

function formatStubMessage(type: number, name: string, params: string[]): string {
  switch (type) {
    case WAMessageStubType.GROUP_CHANGE_SUBJECT: {
      const subject = resolveNonEmptyString(params[0]);
      return subject ? `【群事件】群名已修改：${subject}` : "【群事件】群名已修改";
    }
    case WAMessageStubType.GROUP_CHANGE_DESCRIPTION: {
      const description = resolveNonEmptyString(params[0]);
      return description ? `【群事件】群简介已修改：${description}` : "【群事件】群简介已修改";
    }
    case WAMessageStubType.GROUP_PARTICIPANT_ADD:
    case WAMessageStubType.GROUP_PARTICIPANT_INVITE:
    case WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN: {
      const participants = formatStubParticipants(params);
      return participants ? `【群事件】有人加入：${participants}` : "【群事件】有人加入";
    }
    case WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
    case WAMessageStubType.GROUP_PARTICIPANT_LEAVE: {
      const participants = formatStubParticipants(params);
      return participants ? `【群事件】有人退出：${participants}` : "【群事件】有人退出";
    }
    case WAMessageStubType.CALL_MISSED_VIDEO:
    case WAMessageStubType.CALL_MISSED_VOICE:
    case WAMessageStubType.CALL_MISSED_GROUP_VIDEO:
    case WAMessageStubType.CALL_MISSED_GROUP_VOICE: {
      return "【群事件】未接来电";
    }
    default: {
      const extra = params.length > 0 ? ` 参数=${formatStubParticipants(params)}` : "";
      return `【系统消息】${name}${extra}`;
    }
  }
}

function formatStubParticipants(params: string[]): string {
  const formatted = params
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw) => {
      if (raw.startsWith("{") && raw.endsWith("}")) {
        try {
          const obj = JSON.parse(raw) as Record<string, unknown>;
          const pn = resolveNonEmptyString(obj.pn);
          const phoneNumber = resolveNonEmptyString(obj.phoneNumber);
          const lid = resolveNonEmptyString(obj.lid);
          return pn ?? phoneNumber ?? lid ?? raw;
        } catch {
          return raw;
        }
      }
      return raw;
    });
  return formatted.join(", ");
}

function formatUnixTimestamp(value: unknown): string | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const ms = n < 1_000_000_000_000 ? n * 1000 : n;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function isGroupJid(jid: string): boolean {
  return jid.endsWith("@g.us");
}

function computeReconnectDelayMs(attempt: number): number {
  const normalizedAttempt = Math.max(1, Math.trunc(attempt));
  const base = 1000;
  const cap = 30_000;
  const exponential = Math.min(cap, base * 2 ** Math.min(8, normalizedAttempt - 1));
  const jitter = Math.floor(exponential * (Math.random() * 0.2));
  return exponential + jitter;
}

function buildLocationText(prefix: string, locationValue: unknown): string | null {
  const payload = locationValue as
    | {
        degreesLatitude?: unknown;
        degreesLongitude?: unknown;
        name?: unknown;
        address?: unknown;
        url?: unknown;
      }
    | undefined;
  if (!payload) return null;

  const latitude = resolveFiniteNumber(payload.degreesLatitude);
  const longitude = resolveFiniteNumber(payload.degreesLongitude);
  if (latitude === undefined || longitude === undefined) return null;

  const lines = [`${prefix}: ${latitude}, ${longitude}`];

  const name = resolveNonEmptyString(payload.name);
  if (name) lines.push(`Name: ${name}`);

  const address = resolveNonEmptyString(payload.address);
  if (address) lines.push(`Address: ${address}`);

  const url = resolveNonEmptyString(payload.url);
  if (url) lines.push(`Link: ${url}`);

  lines.push(`Map: https://maps.google.com/?q=${latitude},${longitude}`);
  return lines.join("\n");
}

function resolveFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return value;
  }
  if (typeof value !== "string") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed;
}

function resolveNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

function unwrapMessage(message: unknown): unknown {
  let current = message as
    | {
        ephemeralMessage?: { message?: unknown };
        viewOnceMessage?: { message?: unknown };
        viewOnceMessageV2?: { message?: unknown };
        viewOnceMessageV2Extension?: { message?: unknown };
        documentWithCaptionMessage?: { message?: unknown };
        editedMessage?: { message?: unknown };
      }
    | null
    | undefined;

  // Unwrap common containers used by WhatsApp Web.
  while (current) {
    const next =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.viewOnceMessageV2Extension?.message ??
      current.documentWithCaptionMessage?.message ??
      current.editedMessage?.message;
    if (!next) break;
    current = next as typeof current;
  }

  return current;
}
