import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, realpath as fsRealpath } from "node:fs/promises";
import path from "node:path";

import { createReadTool, type ReadOperations, type ToolDefinition } from "@mariozechner/pi-coding-agent";

type RestrictedReadOptions = {
  cwd: string;
  allowedRoots: string[];
};

export function createRestrictedReadToolDefinition(
  options: RestrictedReadOptions,
): ToolDefinition {
  const cwd = options.cwd;
  const allowedRoots = options.allowedRoots.map((p) => path.resolve(cwd, p));

  let allowedRealRoots: string[] | null = null;
  const getAllowedRealRoots = async (): Promise<string[]> => {
    if (allowedRealRoots) return allowedRealRoots;
    allowedRealRoots = await Promise.all(
      allowedRoots.map(async (root) => {
        try {
          return await fsRealpath(root);
        } catch {
          return root;
        }
      }),
    );
    return allowedRealRoots;
  };

  const isAllowed = async (absolutePath: string): Promise<boolean> => {
    let real: string;
    try {
      real = await fsRealpath(absolutePath);
    } catch {
      real = absolutePath;
    }

    const roots = await getAllowedRealRoots();
    return roots.some((root) => real === root || real.startsWith(`${root}${path.sep}`));
  };

  const operations: ReadOperations = {
    access: async (absolutePath) => {
      await fsAccess(absolutePath, constants.R_OK);
      if (!(await isAllowed(absolutePath))) {
        throw new Error(
          `Access denied: read is restricted to ${allowedRoots
            .map((r) => path.relative(cwd, r) || ".")
            .join(", ")}`,
        );
      }
    },
    readFile: async (absolutePath) => fsReadFile(absolutePath),
    detectImageMimeType: async () => null,
  };

  const tool = createReadTool(cwd, { autoResizeImages: false, operations });

  return {
    name: tool.name,
    label: tool.label,
    description: `${tool.description}\n\nSecurity: read access is restricted on this gateway instance.`,
    parameters: tool.parameters,
    execute: async (toolCallId, params, signal, onUpdate, _ctx) => {
      return tool.execute(
        toolCallId,
        params as Parameters<typeof tool.execute>[1],
        signal,
        onUpdate,
      );
    },
  };
}
