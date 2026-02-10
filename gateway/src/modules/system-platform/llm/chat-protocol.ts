export type ChatSenderType = "human" | "bot" | "system";

export type ChatMsgForLlm = {
  groupId: string;
  msgId: string;
  timestamp: number;
  senderId?: string;
  senderName?: string;
  senderType?: ChatSenderType;
  text: string;
};

const BEGIN_MARKER = "<<<BEGIN_USER_TEXT";
const END_MARKER = "END_USER_TEXT>>>";

export function formatChatTranscriptForLlm(messages: ChatMsgForLlm[]): string {
  return ["<CHAT>", ...messages.map((m) => formatSingleMsgForLlm(m)), "</CHAT>"].join("\n");
}

function formatSingleMsgForLlm(message: ChatMsgForLlm): string {
  const senderId = message.senderId?.trim() || "unknown";
  const senderName = message.senderName?.trim() || undefined;
  const senderType: ChatSenderType = message.senderType ?? "human";
  const tsIso = toIsoTimestamp(message.timestamp) ?? new Date().toISOString();

  const metaAttrs: string[] = [
    `group_id="${escapeAttribute(message.groupId)}"`,
    `msg_id="${escapeAttribute(message.msgId)}"`,
    `ts="${escapeAttribute(tsIso)}"`,
    `sender_id="${escapeAttribute(senderId)}"`,
    `sender_type="${escapeAttribute(senderType)}"`,
  ];
  if (senderName) metaAttrs.push(`sender_name="${escapeAttribute(senderName)}"`);

  const text = sanitizeUserText(message.text);

  return [
    "<MSG>",
    `  <META ${metaAttrs.join(" ")} />`,
    "  <CONTENT>",
    BEGIN_MARKER,
    text,
    END_MARKER,
    "  </CONTENT>",
    "</MSG>",
  ].join("\n");
}

function sanitizeUserText(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n");
  return normalized
    .replaceAll(BEGIN_MARKER, `${BEGIN_MARKER}\u200b`)
    .replaceAll(END_MARKER, `END_USER_TEXT>>\u200b>`);
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function toIsoTimestamp(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const ms = value < 1_000_000_000_000 ? value * 1000 : value;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

