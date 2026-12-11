"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

async function clean() {
  await fs.rm(path.join(root, "dist"), { recursive: true, force: true });
}

if (require.main === module) {
  clean().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { clean };
