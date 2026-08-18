/* AUTO-GENERATED from bridge/claude-bridge-stdio.mjs — do not edit directly.
 * Regenerate with: npm run embed-bridge
 */

export const BRIDGE_SOURCE = `#!/usr/bin/env node
/**
 * stdio <-> HTTP bridge for the Obsidian Claude Bridge plugin.
 *
 * Claude Desktop speaks MCP over stdio (newline-delimited JSON-RPC).
 * The plugin serves MCP over localhost HTTP, because an Obsidian plugin
 * cannot be spawned as a child process. This script joins the two.
 *
 *   CLAUDE_BRIDGE_URL    default http://127.0.0.1:22360
 *   CLAUDE_BRIDGE_TOKEN  required, from the plugin's settings
 */

const URL_BASE = process.env.CLAUDE_BRIDGE_URL || "http://127.0.0.1:22360";
const TOKEN = process.env.CLAUDE_BRIDGE_TOKEN || "";

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function rpcError(id, code, message) {
  out({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

if (!TOKEN) {
  process.stderr.write(
    "claude-bridge: CLAUDE_BRIDGE_TOKEN is not set. Copy the config from " +
      "Obsidian → Settings → Claude Bridge → Copy config.\\n",
  );
}

async function forward(msg) {
  const isNotification = msg.id === undefined || msg.id === null;
  try {
    const res = await fetch(URL_BASE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: \`Bearer \${TOKEN}\`,
      },
      body: JSON.stringify(msg),
    });

    if (res.status === 202 || res.status === 204) return; // notification accepted

    const text = await res.text();

    if (res.status === 401) {
      if (!isNotification) {
        rpcError(msg.id, -32001, "Unauthorized — token mismatch. Re-copy the config from Obsidian.");
      }
      return;
    }

    if (!text) {
      if (!isNotification) rpcError(msg.id, -32603, \`Empty response (HTTP \${res.status})\`);
      return;
    }

    // pass the plugin's JSON-RPC envelope straight through
    process.stdout.write(text.trim() + "\\n");
  } catch (e) {
    if (isNotification) return;
    const hint =
      e && e.cause && e.cause.code === "ECONNREFUSED"
        ? "Obsidian is not running, or the Claude Bridge MCP server is turned off."
        : String((e && e.message) || e);
    rpcError(msg.id, -32603, \`Bridge cannot reach Obsidian: \${hint}\`);
  }
}

let buffer = "";
// declared before the handlers below so ordering is never in question
let queue = Promise.resolve();

process.stdin.setEncoding("utf8");

process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      rpcError(null, -32700, "Parse error");
      continue;
    }
    // queue sequentially so responses keep their order
    queue = queue.then(() => forward(msg));
  }
});

process.stdin.on("end", () => {
  // Let pending replies flush, then release stdin so Node can exit on its own.
  // Calling process.exit() here trips a libuv assertion on Windows while
  // stdout is still draining.
  queue.then(() => {
    process.exitCode = 0;
    process.stdin.pause();
  });
});
`;
