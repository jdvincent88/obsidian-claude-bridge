# Claude Bridge

An Obsidian plugin that makes a vault usable as **durable memory** and **context** for Claude —
across Claude Code, Claude Desktop, and claude.ai.

Three parts, one plugin:

| Part | What it does | Works with |
|---|---|---|
| **Memory layer** | Claude writes durable facts, decisions and preferences into the vault as typed notes. Near-duplicates update in place instead of piling up. | all three |
| **Chat panel** | A sidebar chat that answers from your vault and cites notes as wikilinks. | in Obsidian |
| **Context packer** | Builds a token-budgeted bundle from folders / tags / searches to paste or hand off. | claude.ai, Claude Code |

---

## Why a memory layer at all

Retrieval already works — `obsidian-local-rest-api` exposes the vault over MCP, and Claude Code
can read files directly. What nothing provides is a **place to write back to** with enough
structure that the next session can find it.

A memory here is one file, one fact:

```markdown
---
title: "Magnolia Room drives labor percentage"
type: memory
kind: decision
status: active
confidence: high
statement: "Magnolia Room event revenue is the primary lever for labor cost %, so booking velocity gets marketing priority over cafe covers."
source: claude-code
created: 2026-08-18
updated: 2026-08-18
tags: ["memory", "decision"]
links: ["[[Magnolia Room]]", "[[Labor Cost Classification]]"]
---
```

`statement` is the payload — one sentence a stranger could act on. Everything else is retrieval
metadata. The plugin writes a `CLAUDE.md` into the memory folder describing this format, so
**Claude Code picks up the conventions with no prompting**.

### Deduplication

`remember()` compares each new statement against existing memories of the same kind using a
Dice coefficient over content words. Above the threshold (default `0.72`) it **updates the
existing note** and appends a dated revision callout, rather than creating a second copy.
This is the difference between a memory folder and a junk drawer.

---

## Install

Already installed into `Brain`. For another vault:

```bash
npm install
npm run build
node scripts/install.mjs "C:/path/to/YourVault"
```

Then enable **Claude Bridge** in Settings → Community plugins.

> If the plugin doesn't appear, Obsidian cached its plugin list at startup — restart it, or run
> `obsidian eval code="app.plugins.loadManifests()"`.

---

## The three surfaces

### Claude Code — nothing to configure

Claude Code reads the vault directly. It finds `Memory/CLAUDE.md`, follows the format, and
writes memories as ordinary notes. The plugin's job is keeping that folder coherent and giving
you a UI to prune it.

### Claude Desktop — MCP over a local bridge

Obsidian plugins can't be spawned as child processes, so the plugin serves MCP over
`127.0.0.1` and a tiny stdio script bridges Claude Desktop to it.

1. Settings → Claude Bridge → **Enable local MCP server**
2. Click **Copy config**
3. Paste into `claude_desktop_config.json`:
   - Windows `%APPDATA%\Claude\claude_desktop_config.json`
   - macOS `~/Library/Application Support/Claude/claude_desktop_config.json`
4. Restart Claude Desktop

```json
{
  "mcpServers": {
    "obsidian-vault": {
      "command": "node",
      "args": ["<vault>/.obsidian/plugins/claude-bridge/claude-bridge-stdio.mjs"],
      "env": {
        "CLAUDE_BRIDGE_URL": "http://127.0.0.1:22360",
        "CLAUDE_BRIDGE_TOKEN": "<generated>"
      }
    }
  }
}
```

**Obsidian must be running** for the tools to answer — the bridge returns a clear error rather
than hanging if it isn't.

Tools exposed: `search_notes`, `read_note`, `list_notes`, `recall`, `list_memories`,
`remember`, `forget`, `create_note`, `append_note`.
The last four disappear when *Allow writes* is off.

### claude.ai — context packer

`Cmd/Ctrl+P` → **Pack vault context…**. Pick a source (search / folder / tag / current note /
whole vault), set a budget, build, copy. The bundle is wrapped in `<note path=… title=…>`
elements so Claude can cite precisely.

---


## Network use

Required disclosure.

| When | Where to | What is sent |
|---|---|---|
| You send a message in the chat panel | `api.anthropic.com` | your question, the retrieved note text, and the memory digest |
| Never, otherwise | — | — |

- The plugin makes **no network requests at all** unless you use the chat panel. The memory
  layer, the context packer and the MCP server are entirely local.
- There is **no telemetry, analytics or crash reporting**.
- The MCP server binds to `127.0.0.1` only and is **off by default**. It is not reachable from
  another machine.
- Your Anthropic API key is stored in `.obsidian/plugins/claude-bridge/data.json` in this vault
  and is sent only to `api.anthropic.com` as an auth header.

## Security

- The MCP server binds **loopback only** and requires a bearer token. It is never reachable
  off-machine.
- **Excluded folders** (default `99-Private`, `.smart-env`, `.obsidian`) are filtered out of
  search, reads, packing *and* writes. `read_note` on an excluded path returns a refusal, not
  the file.
- The Anthropic API key lives in this vault's plugin data. If you sync the vault, either
  exclude `.obsidian/plugins/claude-bridge/data.json` or accept that the key travels with it.
- Nothing is sent anywhere unless you use the chat panel.

---

## Commands

| Command | Does |
|---|---|
| Open Claude chat | sidebar chat |
| Open memory browser | browse / filter / prune memories |
| Pack vault context… | build a context bundle |
| Remember selection | turn selected text into a memory |
| Remember this note's summary | memory from frontmatter `summary` or first paragraph |
| Write memory protocol file | regenerate `Memory/CLAUDE.md` |
| Copy Claude Desktop MCP config | config JSON to clipboard |

---

## Settings worth knowing

- **Duplicate threshold** — lower merges more aggressively. Below ~0.6 unrelated memories start
  colliding.
- **Notes retrieved per question** — chat context size. 8 is a reasonable default; the panel
  reports the token estimate per turn.
- **Include memories in chat context** — injects a digest of stored memories into the system
  prompt so the panel knows what previous sessions established.
- **Allow writes over MCP** — off makes Claude Desktop read-only.

---

## Architecture

```
src/
  main.ts           plugin entry, commands, view + settings registration
  settings.ts       settings schema, defaults, settings tab
  memory.ts         MemoryStore — remember/recall/forget, dedupe, protocol file
  retrieval.ts      keyword search, exclusion rules, token estimation
  anthropic.ts      streaming API client (SSE) + non-streaming fallback
  chatView.ts       chat sidebar
  memoryView.ts     memory browser sidebar
  contextPacker.ts  bundle builder + modal
  mcpServer.ts      JSON-RPC/MCP over localhost HTTP
bridge/
  claude-bridge-stdio.mjs   stdio <-> HTTP shim for Claude Desktop
```

Retrieval is deliberately dependency-free keyword scoring (title and heading matches weighted
above body hits, with mild length normalisation) rather than embeddings — it needs no index, no
model, and no background work. Smart Connections already covers semantic search if you want it.

Streaming uses `fetch` with `anthropic-dangerous-direct-browser-access`, falling back to
Obsidian's `requestUrl` if that's blocked.

## Limitations

- Desktop only — the MCP server needs Node APIs.
- Keyword retrieval misses pure synonyms.
- Token counts are estimates (~4 chars/token), used for budgeting only.
- The chat panel sends whole retrieved notes; very large notes are truncated at 6k characters.

MIT.
