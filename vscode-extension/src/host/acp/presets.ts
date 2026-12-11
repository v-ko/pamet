import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AcpAgentPreset } from "@shared/model/types";

export const DEFAULT_ACP_PRESETS: AcpAgentPreset[] = [
  {
    id: "opencode",
    label: "OpenCode (ACP)",
    command: "opencode",
    args: ["acp"],
  },
  {
    id: "vii-acp",
    label: "Vii Local (ACP)",
    command: "vii-acp",
    args: [],
  },
  {
    id: "claude-code-acp",
    label: "Claude Code (ACP)",
    command: "claude-code-acp",
    args: [],
  },
  {
    id: "codex-acp",
    label: "Codex (ACP)",
    command: "codex-acp",
    args: [],
  },
];

async function commandExists(command: string): Promise<boolean> {
  if (!command) return false;
  if (path.isAbsolute(command)) {
    try {
      await fs.access(command, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      await fs.access(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

export async function probeAcpPresets(
  configured: readonly AcpAgentPreset[],
): Promise<AcpAgentPreset[]> {
  const list = configured.length ? configured : DEFAULT_ACP_PRESETS;
  return Promise.all(
    list.map(async (preset) => ({
      ...preset,
      args: Array.isArray(preset.args) ? preset.args : [],
      available: await commandExists(preset.command),
    })),
  );
}
