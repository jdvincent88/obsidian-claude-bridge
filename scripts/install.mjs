#!/usr/bin/env node
/** Copy the built plugin into one or more vaults. */
import { copyFileSync, mkdirSync, existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ID = "claude-bridge";

const vaults = process.argv.slice(2);
if (vaults.length === 0) {
  console.error("usage: node scripts/install.mjs <vault-path> [more-vaults...]");
  process.exit(1);
}

const files = [
  ["main.js", "main.js"],
  ["manifest.json", "manifest.json"],
  ["styles.css", "styles.css"],
  ["bridge/claude-bridge-stdio.mjs", "claude-bridge-stdio.mjs"],
];

for (const vault of vaults) {
  const dest = join(vault, ".obsidian", "plugins", ID);
  if (!existsSync(join(vault, ".obsidian"))) {
    console.error(`! not an Obsidian vault: ${vault}`);
    continue;
  }
  mkdirSync(dest, { recursive: true });
  for (const [from, to] of files) {
    copyFileSync(join(root, from), join(dest, to));
  }
  console.log(`installed -> ${dest}`);
}
