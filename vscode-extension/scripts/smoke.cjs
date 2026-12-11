"use strict";

// Runs the packaged VSIX in an isolated desktop VS Code window and disposable
// Git fixture. No user settings, extensions, or existing workspaces are touched.
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { parseArgs, promisify } = require("node:util");
const { spawn } = require("node:child_process");
const execFile = promisify(require("node:child_process").execFile);

const project = path.resolve(__dirname, "..");

function runDesktopProcess(executable, args, options, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      ...options,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let failure;

    function terminate() {
      if (!child.pid) return;
      if (process.platform === "win32") {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const killer = spawn(
          "taskkill.exe",
          ["/pid", String(child.pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        );
        killer.on("error", () => child.kill());
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    }

    function interrupted() {
      failure = new Error("Desktop smoke interrupted.");
      terminate();
    }
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);

    const timer = setTimeout(() => {
      failure = new Error(
        `Desktop smoke exceeded ${timeout} ms; isolated process group terminated.`,
      );
      terminate();
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeout);

    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-2 * 1024 * 1024);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2 * 1024 * 1024);
    });

    function cleanup() {
      clearTimeout(timer);
      process.removeListener("SIGINT", interrupted);
      process.removeListener("SIGTERM", interrupted);
      terminate();
    }

    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      if (failure || code !== 0) {
        reject(
          Object.assign(
            failure ?? new Error(`Desktop smoke exited ${code ?? signal}.`),
            { stdout, stderr },
          ),
        );
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

async function allocatePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function main() {
  const { values } = parseArgs({
    options: { vsix: { type: "string" } },
  });

  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), "pamet-review-smoke-"),
  );
  const root = path.join(temporary, "fixture");
  const user = path.join(temporary, "user");
  const extensions = path.join(temporary, "extensions");
  const shared = path.join(temporary, "shared");

  const executable =
    process.env.VSCODE_EXECUTABLE ??
    (process.platform === "darwin"
      ? "/Applications/Visual Studio Code.app/Contents/MacOS/Code"
      : process.platform === "win32"
        ? path.join(
            process.env.LOCALAPPDATA ?? "",
            "Programs",
            "Microsoft VS Code",
            "Code.exe",
          )
        : "/usr/share/code/code");

  const cli =
    process.env.VSCODE_CLI ??
    (process.platform === "darwin"
      ? path.resolve(path.dirname(executable), "../Resources/app/bin/code")
      : path.join(
          path.dirname(executable),
          "bin",
          process.platform === "win32" ? "code.cmd" : "code",
        ));

  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.toUpperCase().startsWith("GIT_"),
    ),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: "",
  });
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VSCODE_IPC_HOOK_CLI;

  try {
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(path.join(user, "User"), { recursive: true });

    await fs.writeFile(
      path.join(user, "User", "settings.json"),
      JSON.stringify(
        {
          "telemetry.telemetryLevel": "off",
          "update.mode": "none",
          "workbench.enableExperiments": false,
          "extensions.autoUpdate": false,
          "extensions.autoCheckUpdates": false,
          "workbench.startupEditor": "none",
          "security.workspace.trust.enabled": false,
          "git.enabled": false,
          "workbench.colorTheme": process.env.SMOKE_THEME ?? "Default Dark+",
          "chat.disableAIFeatures": true,
          "pametReview.syntaxHighlighting": true,
          "pametReview.mcpPort": 0,
          "pametReview.acpAgents": [
            {
              id: "smoke-acp",
              label: "Smoke ACP Agent",
              command: process.execPath,
              args: [path.join(project, "test", "mock-acp-smoke-agent.mjs")],
            },
          ],
        },
        null,
        2,
      ),
    );

    // Build disposable Git repo fixture.
    const fixtureEnv = {
      ...env,
      XDG_CONFIG_HOME: path.join(temporary, "config"),
    };
    const git = (...args) =>
      execFile("git", args, { cwd: root, env: fixtureEnv, timeout: 15000 });

    await git("init", "-b", "main");
    await git("config", "core.autocrlf", "false");
    await git("config", "user.name", "Smoke Test");
    await git("config", "user.email", "smoke@example.invalid");

    await fs.writeFile(
      path.join(root, ".gitignore"),
      "notes.md\n*.review.snapshot.json\nsmoke-result.json\nsmoke-trace.log\n",
    );

    // Use a real TypeScript file so VS Code TextMate + onig.wasm highlight real syntax.
    const realSource = await fs.readFile(
      path.join(project, "src", "host", "git.ts"),
      "utf8",
    );
    await fs.writeFile(path.join(root, "lib.ts"), realSource);

    const navSource = [
      "export function alpha(): string {",
      '  const value = "before";',
      "  return value;",
      "}",
      ...Array.from({ length: 18 }, (_, i) => `// spacer ${i}`),
      "export function beta(): number {",
      "  const legacy = 41;",
      "  return legacy + 1;",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, "nav.ts"), navSource);
    await fs.writeFile(
      path.join(root, "gone.ts"),
      "export const deletedHelper = () => true;\n",
    );
    await fs.writeFile(
      path.join(root, "widget.html"),
      "<!doctype html><html><body><div id='embed-ok'>Pamet HTML Embed OK</div></body></html>\n",
    );
    await fs.writeFile(
      path.join(root, "diagram.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="24"><rect width="80" height="24" fill="#4f46e5"/></svg>\n',
    );

    await git("add", ".");
    await git("commit", "-m", "initial fixture");

    // Apply unstaged working tree changes: modify lib.ts & nav.ts, delete gone.ts, add new.ts.
    await fs.writeFile(
      path.join(root, "lib.ts"),
      realSource.replace("export ", "// smoke-changed\nexport "),
    );
    await fs.writeFile(
      path.join(root, "nav.ts"),
      navSource
        .replace('"before"', '"after"')
        .replace("  const legacy = 41;\n  return legacy + 1;\n", "  return 42;\n"),
    );
    await fs.unlink(path.join(root, "gone.ts"));
    await fs.writeFile(path.join(root, "new.ts"), "export const brandNew = 7;\n");

    // Document containing clean movable/editable sections plus a lone fence at the end.
    await fs.writeFile(
      path.join(root, "notes.md"),
      [
        "# Smoke Review",
        "",
        "- First point.",
        "",
        "Movable checklist paragraph for arc test.",
        "",
        "## Overview",
        "",
        "End anchor paragraph.",
        "",
        "- The agent proposes changes through reversible deltas.",
        "",
        "```",
        "",
        "## Legacy section",
        "",
        "Old reference to `nav.ts:2` and old footer.",
        "",
      ].join("\n"),
    );

    const pkg = JSON.parse(
      await fs.readFile(path.join(project, "package.json"), "utf8"),
    );
    const vsixPath =
      values.vsix !== undefined
        ? path.resolve(values.vsix)
        : path.join(project, "dist", `${pkg.name}-${pkg.version}.vsix`);

    // Install packaged VSIX into the disposable extensions directory.
    const installArgs = [
      "--user-data-dir",
      user,
      "--extensions-dir",
      extensions,
      "--shared-data-dir",
      shared,
      "--install-extension",
      vsixPath,
      "--force",
    ];
    const windows = process.platform === "win32";
    const quote = (v) => {
      if (/["%!\r\n]/.test(v)) {
        throw new Error("Windows smoke paths cannot contain shell expansion characters.");
      }
      return `"${v}"`;
    };
    const install = await runDesktopProcess(
      windows ? quote(cli) : cli,
      windows ? installArgs.map(quote) : installArgs,
      { env, ...(windows ? { shell: true } : {}) },
      45000,
    );
    console.log(install.stdout.trim());

    const installed = (await fs.readdir(extensions)).find((name) =>
      name.startsWith(`${pkg.publisher}.${pkg.name}-`),
    );
    if (!installed) {
      throw new Error(
        `Packaged VSIX (${pkg.publisher}.${pkg.name}) was not installed into disposable extensions dir.`,
      );
    }

    const cdpPort = await allocatePort();
    const run = await runDesktopProcess(
      executable,
      [
        "--user-data-dir",
        user,
        "--extensions-dir",
        extensions,
        "--shared-data-dir",
        shared,
        "--extensionDevelopmentPath",
        path.join(extensions, installed),
        "--extensionTestsPath",
        path.join(project, "test", "host-smoke.cjs"),
        `--remote-debugging-port=${cdpPort}`,
        "--skip-welcome",
        "--skip-release-notes",
        root,
      ],
      {
        env: {
          ...env,
          PAMET_REVIEW_SMOKE_ROOT: root,
          PAMET_REVIEW_SMOKE_PORT: String(cdpPort),
        },
      },
      120000,
    );

    if (run.stdout.trim()) console.log(run.stdout.trim());
    if (run.stderr.trim()) console.log(run.stderr.trim());

    const report = JSON.parse(
      await fs.readFile(path.join(root, "smoke-result.json"), "utf8"),
    );
    const trace = await fs.readFile(path.join(root, "smoke-trace.log"), "utf8");
    console.log(
      trace
        .split("\n")
        .filter((line) => /^(CHECK|FAIL|FINISHED)\b/.test(line))
        .join("\n"),
    );
    if (!report.ok) {
      throw new Error(report.error || "Desktop smoke reported failure.");
    }
    console.log("Pamet Guided Review desktop smoke test PASSED.");
  } catch (error) {
    console.error(error.stdout ?? "", error.stderr ?? "");
    const report = await fs
      .readFile(path.join(root, "smoke-result.json"), "utf8")
      .catch(() => "No smoke-result.json was written.");
    console.error("smoke-result.json:", report);
    const trace = await fs
      .readFile(path.join(root, "smoke-trace.log"), "utf8")
      .catch(() => "No smoke-trace.log was written.");
    console.error("smoke-trace.log:\n" + trace);
    for (const entry of await fs
      .readdir(path.join(user, "logs"), { recursive: true })
      .catch(() => [])) {
      if (entry.endsWith("exthost.log") || entry.endsWith("renderer.log")) {
        const logText = await fs
          .readFile(path.join(user, "logs", entry), "utf8")
          .catch(() => "");
        console.error(`--- ${entry} ---\n${logText.slice(-10000)}`);
      }
    }
    throw error;
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
