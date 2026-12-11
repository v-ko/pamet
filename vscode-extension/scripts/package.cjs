"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const vsce = require("@vscode/vsce");

const root = path.resolve(__dirname, "..");

async function packageExtension(options = {}) {
  const pkg = JSON.parse(
    await fs.readFile(path.join(root, "package.json"), "utf8"),
  );
  const packagePath =
    options.packagePath ??
    path.join(root, "dist", `${pkg.name}-${pkg.version}.vsix`);

  await fs.mkdir(path.dirname(packagePath), { recursive: true });
  // Remove any previously packaged VSIX in dist/ before vsce collects files.
  await fs.rm(packagePath, { force: true });

  // All host (esbuild -> dist/extension.cjs + dist/onig.wasm) and webview
  // (vite -> dist/webview/*) runtime code is fully bundled, so no node_modules
  // are needed inside the VSIX (`dependencies: false`).
  // createVSIX invokes `vscode:prepublish` automatically before collecting files.
  await vsce.createVSIX({
    cwd: root,
    packagePath,
    dependencies: false,
    useYarn: false,
    allowMissingRepository: true,
    allowStarActivation: false,
  });

  const stat = await fs.stat(packagePath);
  console.log(
    `Packaged VSIX -> ${path.relative(root, packagePath)} (${(stat.size / 1024).toFixed(1)} KiB)`,
  );
  return packagePath;
}

if (require.main === module) {
  packageExtension().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { packageExtension };
