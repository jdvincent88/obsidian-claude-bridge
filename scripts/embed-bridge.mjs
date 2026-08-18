#!/usr/bin/env node
/**
 * Embed bridge/claude-bridge-stdio.mjs into src/bridgeSource.ts.
 *
 * Obsidian's community plugin installer only ever downloads main.js,
 * manifest.json and styles.css from a release — a fourth file is never
 * installed. So the stdio bridge has to ride along inside main.js and be
 * written to disk by the plugin at runtime.
 */
import { readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "bridge", "claude-bridge-stdio.mjs"), "utf8");

const escaped = src
  .replace(/\\/g, "\\\\")
  .replace(/`/g, "\\`")
  .replace(/\$\{/g, "\\${");

const out =
  "/* AUTO-GENERATED from bridge/claude-bridge-stdio.mjs — do not edit directly.\n" +
  " * Regenerate with: npm run embed-bridge\n" +
  " */\n\n" +
  "export const BRIDGE_SOURCE = `" +
  escaped +
  "`;\n";

writeFileSync(join(root, "src", "bridgeSource.ts"), out);
console.log(`embedded ${src.length} bytes -> src/bridgeSource.ts`);
