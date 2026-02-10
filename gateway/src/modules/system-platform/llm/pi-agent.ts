import path from "node:path";

import type { ImageContent } from "@mariozechner/pi-ai";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  readTool,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@mariozechner/pi-coding-agent";
import type { Logger } from "pino";

import { ASK_THE_MAP_SYSTEM_PROMPT } from "./system-prompt";
import { createRestrictedReadToolDefinition } from "./tools/restricted-read";

type AskTheMapAgentOptions = {
  cwd: string;
  agentDir: string;
  skillsDir: string;
  logger: Logger;
  geminiApiUrl?: string;
  geminiModel: string;
};

export class AskTheMapAgentPool {
  private readonly sessions = new Map<string, AgentSession>();

  private constructor(
    private readonly opts: AskTheMapAgentOptions,
    private readonly shared: {
      authStorage: AuthStorage;
      modelRegistry: ModelRegistry;
      settingsManager: SettingsManager;
      resourceLoader: DefaultResourceLoader;
      modelProvider: string;
      modelId: string;
    },
  ) {}

  static async create(options: AskTheMapAgentOptions): Promise<AskTheMapAgentPool> {
    const settingsManager = SettingsManager.inMemory({
      defaultProvider: "google",
      defaultModel: options.geminiModel,
      defaultThinkingLevel: "low",
      enableSkillCommands: false,
    });

    const authStorage = new AuthStorage(path.join(options.agentDir, "auth.json"));
    const modelRegistry = new ModelRegistry(authStorage, path.join(options.agentDir, "models.json"));
    if (options.geminiApiUrl) {
      modelRegistry.registerProvider("google", { baseUrl: options.geminiApiUrl });
    }

    const resourceLoader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: options.agentDir,
      settingsManager,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalSkillPaths: [options.skillsDir],
      systemPrompt: ASK_THE_MAP_SYSTEM_PROMPT,
    });
    await resourceLoader.reload();

    return new AskTheMapAgentPool(options, {
      authStorage,
      modelRegistry,
      settingsManager,
      resourceLoader,
      modelProvider: "google",
      modelId: options.geminiModel,
    });
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  async resetSession(chatId: string): Promise<boolean> {
    const session = this.sessions.get(chatId);
    if (!session) return false;
    const ok = await session.newSession();
    if (!ok) return false;
    this.opts.logger.info({ chatId }, "agent.session.reset");
    return true;
  }

  async prompt(
    chatId: string,
    text: string,
    options?: { images?: ImageContent[] },
  ): Promise<string> {
    const session = await this.getOrCreateSession(chatId);

    let buffer = "";
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "message_start") {
        const role = (event.message as { role?: unknown }).role;
        if (role === "assistant") buffer = "";
      }

      if (event.type === "message_update") {
        const evt = event.assistantMessageEvent as { type?: unknown; delta?: unknown };
        if (evt.type === "text_delta" && typeof evt.delta === "string") {
          buffer += evt.delta;
        }
      }

      if (event.type === "message_end") {
        const role = (event.message as { role?: unknown }).role;
        if (role !== "assistant") return;
        if (buffer.trim()) return;
        const content = (event.message as { content?: unknown }).content;
        if (!Array.isArray(content)) return;
        buffer = content
          .map((part) =>
            part && typeof part === "object" && (part as { type?: unknown }).type === "text"
              ? String((part as { text?: unknown }).text ?? "")
              : "",
          )
          .join("")
          .trim();
      }
    });

    try {
      const images = options?.images && options.images.length > 0 ? options.images : undefined;
      await session.prompt(text, images ? { images } : undefined);
      return buffer.trim();
    } finally {
      unsubscribe();
    }
  }

  private async getOrCreateSession(chatId: string): Promise<AgentSession> {
    const existing = this.sessions.get(chatId);
    if (existing) return existing;

    let model = this.shared.modelRegistry.find(this.shared.modelProvider, this.shared.modelId);
    if (!model) {
      model = this.resolveAliasedModelId(this.shared.modelProvider, this.shared.modelId);
      if (model) {
        this.opts.logger.info(
          {
            provider: this.shared.modelProvider,
            requested: this.shared.modelId,
            resolved: model.id,
          },
          "agent.model.resolved_alias",
        );
      }
    }
    if (!model) {
      const fallbackModel = this.shared.modelRegistry
        .getAll()
        .find((candidate) => candidate.provider === this.shared.modelProvider);
      if (fallbackModel) {
        model = {
          ...fallbackModel,
          id: this.shared.modelId,
          name: this.shared.modelId,
        };
        this.opts.logger.warn(
          {
            provider: this.shared.modelProvider,
            model: this.shared.modelId,
            basedOn: fallbackModel.id,
          },
          "agent.model.synthetic",
        );
      }
    }

    if (!model) {
      throw new Error(`Model not found: ${this.shared.modelProvider}/${this.shared.modelId}`);
    }

    const restrictedReadTool = createRestrictedReadToolDefinition({
      cwd: this.opts.cwd,
      allowedRoots: [this.opts.skillsDir],
    });

    const { session } = await createAgentSession({
      cwd: this.opts.cwd,
      agentDir: this.opts.agentDir,
      authStorage: this.shared.authStorage,
      modelRegistry: this.shared.modelRegistry,
      settingsManager: this.shared.settingsManager,
      resourceLoader: this.shared.resourceLoader,
      sessionManager: SessionManager.inMemory(this.opts.cwd),
      model,
      thinkingLevel: "low",
      // Only enable "read" in the base tool set; override it with our restricted implementation.
      tools: [readTool],
      customTools: [restrictedReadTool],
    });

    this.opts.logger.info({ chatId }, "agent.session.created");
    this.sessions.set(chatId, session);
    return session;
  }

  private resolveAliasedModelId(provider: string, modelId: string) {
    const requested = modelId.trim();
    if (!requested) return undefined;

    const all = this.shared.modelRegistry
      .getAll()
      .filter((candidate) => candidate.provider === provider);

    const direct = all.find(
      (candidate) =>
        candidate.id === requested ||
        candidate.id === `${provider}/${requested}` ||
        candidate.id.endsWith(`/${requested}`),
    );
    if (direct) return direct;

    const requestedBase = requested.split("/").at(-1);
    if (!requestedBase) return undefined;
    return all.find((candidate) => candidate.id.split("/").at(-1) === requestedBase);
  }
}
