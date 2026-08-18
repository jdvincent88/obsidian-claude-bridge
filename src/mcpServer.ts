import { createServer, type Server, type IncomingMessage, type ServerResponse } from "http";
import { Notice, TFile, normalizePath } from "obsidian";
import type ClaudeBridgePlugin from "./main";
import type { MemoryKind } from "./settings";
import { isExcluded } from "./retrieval";

const PROTOCOL_VERSION = "2024-11-05";

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type ToolHandler = (args: Record<string, any>) => Promise<string>;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write?: boolean;
  handler: ToolHandler;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

export class McpServer {
  private server: Server | null = null;

  constructor(private plugin: ClaudeBridgePlugin) {}

  get running(): boolean {
    return this.server !== null;
  }

  /* ------------------------------------------------------------------ tools */

  private tools(): ToolDef[] {
    const p = this.plugin;
    const ex = () => p.settings.packerExcludeFolders;

    const defs: ToolDef[] = [
      {
        name: "search_notes",
        description:
          "Search the Obsidian vault by keyword. Returns ranked notes with a short excerpt. Use this before reading, to find which notes are relevant.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search terms." },
            limit: { type: "number", description: "Max results (default 10)." },
          },
          required: ["query"],
        },
        handler: async (a) => {
          const hits = await p.retriever.search(str(a.query), num(a.limit, 10));
          if (hits.length === 0) return "No matching notes.";
          return hits
            .map(
              (h) =>
                `## ${h.file.basename}\npath: ${h.file.path}\nscore: ${h.score.toFixed(2)}\n\n${h.excerpt}`,
            )
            .join("\n\n---\n\n");
        },
      },
      {
        name: "read_note",
        description:
          "Read the full contents of one note, by vault path or by note title.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Vault path or note title." },
          },
          required: ["path"],
        },
        handler: async (a) => {
          const target = str(a.path);
          const f = p.retriever.resolve(target);
          if (!f) return `Not found: ${target}`;
          if (isExcluded(f.path, ex())) return `That note is in an excluded folder.`;
          return await p.app.vault.cachedRead(f);
        },
      },
      {
        name: "list_notes",
        description:
          "List note paths, optionally limited to one folder. Use to understand vault structure.",
        inputSchema: {
          type: "object",
          properties: {
            folder: { type: "string", description: "Folder path, or omit for all." },
            limit: { type: "number", description: "Max paths (default 200)." },
          },
        },
        handler: async (a) => {
          const folder = normalizePath(str(a.folder)).replace(/^\/+|\/+$/g, "");
          const limit = num(a.limit, 200);
          const files = p.app.vault
            .getMarkdownFiles()
            .filter((f) => !isExcluded(f.path, ex()))
            .filter((f) => !folder || f.path === folder || f.path.startsWith(folder + "/"))
            .slice(0, limit)
            .map((f) => f.path);
          return files.length ? files.join("\n") : "No notes found.";
        },
      },
      {
        name: "recall",
        description:
          "Search Claude's durable memories about this user and their work. Call this at the start of a task to load what is already known.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "What to recall. Empty returns the most recent." },
            kind: {
              type: "string",
              enum: ["fact", "decision", "preference", "project", "reference", "person"],
            },
            limit: { type: "number" },
          },
        },
        handler: async (a) => {
          const recs = p.memory.recall(
            str(a.query),
            num(a.limit, 15),
            a.kind ? (str(a.kind) as MemoryKind) : undefined,
          );
          if (recs.length === 0) return "No memories matched.";
          return recs
            .map(
              (r) =>
                `- [${r.kind}] ${r.statement || r.title}` +
                (r.links.length ? `\n  links: ${r.links.join(", ")}` : "") +
                `\n  (${r.file.path}, updated ${r.updated})`,
            )
            .join("\n");
        },
      },
      {
        name: "list_memories",
        description: "List all durable memories, newest first.",
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string" },
            limit: { type: "number" },
          },
        },
        handler: async (a) => {
          let recs = p.memory.list();
          if (a.kind) recs = recs.filter((r) => r.kind === str(a.kind));
          recs = recs.slice(0, num(a.limit, 100));
          if (recs.length === 0) return "No memories stored yet.";
          return recs
            .map((r) => `- [${r.kind}] ${r.title} — ${r.statement}`)
            .join("\n");
        },
      },
      /* ------------------------------------------------------------ writes */
      {
        name: "remember",
        description:
          "Save a durable memory into the vault. Use for stable facts, decisions, preferences and project context that should survive this conversation. One fact per call. Near-duplicates update the existing memory instead of creating a second copy.",
        write: true,
        inputSchema: {
          type: "object",
          properties: {
            statement: {
              type: "string",
              description: "One sentence — the thing to remember.",
            },
            title: { type: "string", description: "Optional short name." },
            kind: {
              type: "string",
              enum: ["fact", "decision", "preference", "project", "reference", "person"],
            },
            why: { type: "string", description: "Why this matters." },
            tags: { type: "array", items: { type: "string" } },
            links: {
              type: "array",
              items: { type: "string" },
              description: 'Related notes as wikilinks, e.g. "[[Magnolia Room]]".',
            },
            confidence: { type: "string", enum: ["low", "medium", "high"] },
          },
          required: ["statement"],
        },
        handler: async (a) => {
          const res = await p.memory.remember({
            statement: str(a.statement),
            title: a.title ? str(a.title) : undefined,
            kind: a.kind ? (str(a.kind) as MemoryKind) : undefined,
            why: a.why ? str(a.why) : undefined,
            tags: arr(a.tags),
            links: arr(a.links),
            confidence: a.confidence as "low" | "medium" | "high" | undefined,
            source: "claude-desktop",
          });
          return res.action === "updated"
            ? `Updated existing memory "${res.title}" (${res.path}) rather than creating a duplicate.`
            : `Created memory "${res.title}" at ${res.path}.`;
        },
      },
      {
        name: "forget",
        description: "Delete a memory by title or path. Moves it to trash.",
        write: true,
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
        },
        handler: async (a) => {
          const ok = await p.memory.forget(str(a.title));
          return ok ? `Forgot "${str(a.title)}".` : `No memory named "${str(a.title)}".`;
        },
      },
      {
        name: "create_note",
        description: "Create a new note in the vault. Fails if the path already exists.",
        write: true,
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Vault path ending in .md" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
        handler: async (a) => {
          let path = normalizePath(str(a.path));
          if (!path.endsWith(".md")) path += ".md";
          if (isExcluded(path, ex())) return "That folder is excluded from writes.";
          if (p.app.vault.getAbstractFileByPath(path)) return `Already exists: ${path}`;
          const dir = path.split("/").slice(0, -1).join("/");
          if (dir) await p.memory.ensureFolder(dir);
          await p.app.vault.create(path, str(a.content));
          return `Created ${path}`;
        },
      },
      {
        name: "append_note",
        description: "Append text to the end of an existing note.",
        write: true,
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
        handler: async (a) => {
          const f = p.retriever.resolve(str(a.path));
          if (!f) return `Not found: ${str(a.path)}`;
          if (isExcluded(f.path, ex())) return "That folder is excluded from writes.";
          await p.app.vault.append(f as TFile, "\n" + str(a.content) + "\n");
          return `Appended to ${f.path}`;
        },
      },
    ];

    return this.plugin.settings.mcpAllowWrites ? defs : defs.filter((d) => !d.write);
  }

  /* ----------------------------------------------------------------- rpc */

  private async dispatch(req: RpcRequest): Promise<unknown | null> {
    switch (req.method) {
      case "initialize":
        return {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "obsidian-claude-bridge", version: "1.0.0" },
        };

      case "notifications/initialized":
        return null; // notification — no response

      case "ping":
        return {};

      case "tools/list":
        return {
          tools: this.tools().map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        };

      case "tools/call": {
        const name = str(req.params?.["name"]);
        const args = (req.params?.["arguments"] ?? {}) as Record<string, any>;
        const tool = this.tools().find((t) => t.name === name);
        if (!tool) {
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
        }
        try {
          const text = await tool.handler(args);
          return { content: [{ type: "text", text }] };
        } catch (e) {
          return {
            content: [
              { type: "text", text: `Tool "${name}" failed: ${(e as Error).message}` },
            ],
            isError: true,
          };
        }
      }

      default:
        throw Object.assign(new Error(`Method not found: ${req.method}`), {
          code: -32601,
        });
    }
  }

  /* --------------------------------------------------------------- server */

  async start(): Promise<void> {
    await this.stop();
    const { mcpPort, mcpToken } = this.plugin.settings;

    this.server = createServer((rq, rs) => void this.handle(rq, rs, mcpToken));

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", (err: NodeJS.ErrnoException) => {
        this.server = null;
        if (err.code === "EADDRINUSE") {
          new Notice(`Claude Bridge: port ${mcpPort} is already in use.`);
        } else {
          new Notice(`Claude Bridge: ${err.message}`);
        }
        reject(err);
      });
      // bind to loopback only — never expose the vault on the network
      this.server!.listen(mcpPort, "127.0.0.1", () => resolve());
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private async handle(rq: IncomingMessage, rs: ServerResponse, token: string) {
    const send = (code: number, obj: unknown) => {
      const payload = JSON.stringify(obj);
      rs.writeHead(code, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      rs.end(payload);
    };

    if (rq.method === "GET" && rq.url === "/health") {
      return send(200, { ok: true, vault: this.plugin.app.vault.getName() });
    }
    if (rq.method !== "POST") {
      rs.writeHead(405).end();
      return;
    }

    const auth = rq.headers["authorization"];
    if (!token || auth !== `Bearer ${token}`) {
      return send(401, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized" },
      });
    }

    let raw = "";
    for await (const chunk of rq) {
      raw += chunk;
      if (raw.length > 8 * 1024 * 1024) {
        rs.writeHead(413).end();
        return;
      }
    }

    let body: RpcRequest | RpcRequest[];
    try {
      body = JSON.parse(raw);
    } catch {
      return send(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }

    const one = async (r: RpcRequest) => {
      try {
        const result = await this.dispatch(r);
        if (result === null) return null; // notification
        return { jsonrpc: "2.0" as const, id: r.id ?? null, result };
      } catch (e) {
        const err = e as Error & { code?: number };
        return {
          jsonrpc: "2.0" as const,
          id: r.id ?? null,
          error: { code: err.code ?? -32603, message: err.message },
        };
      }
    };

    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(one))).filter(Boolean);
      return out.length ? send(200, out) : rs.writeHead(204).end();
    }

    const out = await one(body);
    if (!out) {
      rs.writeHead(202).end();
      return;
    }
    send(200, out);
  }
}
