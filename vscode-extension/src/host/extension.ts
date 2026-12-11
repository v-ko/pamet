import * as vscode from "vscode";
import { ReviewHost } from "./ReviewHost";

let host: ReviewHost | undefined;

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  host = new ReviewHost(vscode, context);
  context.subscriptions.push(host);
  await host.activate();
}

export function deactivate(): void {
  host?.dispose();
  host = undefined;
}
