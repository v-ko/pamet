import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AcpAgentPreset, AcpTransportKind } from "@shared/model/types";

/**
 * Default ACP endpoints are intentionally empty — users add whichever generic
 * stdio (`copilot --acp`, etc.) or WS/HTTP ACP endpoints they actually use.
 */
export const DEFAULT_ACP_PRESETS: AcpAgentPreset[] = [];

export function inferAcpTransport(preset: AcpAgentPreset): AcpTransportKind {
  if (
    preset.transport === "ws" ||
    preset.transport === "http" ||
    preset.transport === "stdio"
  ) {
    return preset.transport;
  }
  const url = preset.url?.trim() ?? "";
  if (/^wss?:\/\//i.test(url)) return "ws";
  if (/^https?:\/\//i.test(url)) return "http";
  return "stdio";
}

async function commandExists(command: string | undefined): Promise<boolean> {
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
  return Promise.all(
    configured.map(async (preset) => {
      const transport = inferAcpTransport(preset);
      const available =
        transport === "stdio"
          ? await commandExists(preset.command)
          : Boolean(preset.url?.trim());
      return {
        ...preset,
        transport,
        args: Array.isArray(preset.args) ? preset.args : [],
        available,
      };
    }),
  );
}
