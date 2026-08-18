import { App, TFile, TFolder, normalizePath, Notice } from "obsidian";
import type { ClaudeBridgeSettings, MemoryKind } from "./settings";

export interface MemoryRecord {
  file: TFile;
  title: string;
  kind: MemoryKind;
  statement: string;
  tags: string[];
  links: string[];
  created: string;
  updated: string;
  source: string;
  confidence: string;
}

export interface RememberInput {
  statement: string;
  title?: string;
  kind?: MemoryKind;
  tags?: string[];
  links?: string[];
  source?: string;
  confidence?: "low" | "medium" | "high";
  why?: string;
}

export interface RememberResult {
  action: "created" | "updated";
  path: string;
  title: string;
  mergedWith?: string;
}

const STOP = new Set(
  ("a an the and or but if then than that this these those is are was were be been being " +
    "of to in on at for with from by as it its his her their our your my me he she they we you i " +
    "do does did done have has had will would can could should may might must not no yes " +
    "about into over under again further once here there when where why how all any both each " +
    "few more most other some such only own same so too very s t just dont now")
    .split(" "),
);

function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

/** Dice coefficient over content words — cheap, dependency-free, good enough for dedupe. */
export function similarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return (2 * inter) / (A.size + B.size);
}

function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function slugify(s: string): string {
  return (
    s
      .replace(/[:\\/|?*<>"#^[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 70)
      .replace(/[. ]+$/, "") || "Memory"
  );
}

/** Derive a short title from a statement when the caller didn't supply one. */
function deriveTitle(statement: string): string {
  const firstSentence = statement.split(/(?<=[.!?])\s/)[0] ?? statement;
  const words = firstSentence.split(/\s+/).slice(0, 9).join(" ");
  return slugify(words.replace(/[.,;:]$/, ""));
}

function yamlList(items: string[]): string {
  if (items.length === 0) return "[]";
  return "[" + items.map((i) => `"${i.replace(/"/g, "'")}"`).join(", ") + "]";
}

export class MemoryStore {
  constructor(
    private app: App,
    private settings: () => ClaudeBridgeSettings,
  ) {}

  get folder(): string {
    return normalizePath(this.settings().memoryFolder || "Memory");
  }

  async ensureFolder(path?: string): Promise<void> {
    const target = normalizePath(path ?? this.folder);
    const parts = target.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      const existing = this.app.vault.getAbstractFileByPath(cur);
      if (!existing) {
        await this.app.vault.createFolder(cur).catch(() => {
          /* raced with another writer; fine */
        });
      } else if (!(existing instanceof TFolder)) {
        throw new Error(`Cannot create folder "${cur}" — a file already exists there.`);
      }
    }
  }

  /** All memory notes currently in the vault. */
  list(): MemoryRecord[] {
    const prefix = this.folder + "/";
    const out: MemoryRecord[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(prefix)) continue;
      const cache = this.app.metadataCache.getFileCache(file);
      const fm = cache?.frontmatter;
      if (!fm || fm["type"] !== "memory") continue;
      out.push({
        file,
        title: String(fm["title"] ?? file.basename),
        kind: (fm["kind"] ?? "fact") as MemoryKind,
        statement: String(fm["statement"] ?? ""),
        tags: Array.isArray(fm["tags"]) ? fm["tags"].map(String) : [],
        links: Array.isArray(fm["links"]) ? fm["links"].map(String) : [],
        created: String(fm["created"] ?? ""),
        updated: String(fm["updated"] ?? ""),
        source: String(fm["source"] ?? ""),
        confidence: String(fm["confidence"] ?? "medium"),
      });
    }
    out.sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));
    return out;
  }

  /** Read the prose body of a memory (everything after frontmatter). */
  async body(rec: MemoryRecord): Promise<string> {
    const raw = await this.app.vault.cachedRead(rec.file);
    return raw.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  }

  /**
   * Save a memory. If an existing memory is close enough, update that one
   * instead of creating a near-duplicate.
   */
  async remember(input: RememberInput): Promise<RememberResult> {
    const s = this.settings();
    const statement = input.statement.trim();
    if (!statement) throw new Error("A memory needs a statement.");

    await this.ensureFolder();

    const kind = input.kind ?? s.memoryDefaultKind;
    const title = slugify(input.title?.trim() || deriveTitle(statement));

    // dedupe against existing memories of the same kind
    let best: { rec: MemoryRecord; score: number } | null = null;
    for (const rec of this.list()) {
      if (rec.kind !== kind) continue;
      const score = Math.max(
        similarity(rec.statement || rec.title, statement),
        similarity(rec.title, title),
      );
      if (!best || score > best.score) best = { rec, score };
    }

    if (best && best.score >= s.memoryDedupeThreshold) {
      await this.updateExisting(best.rec, input, statement);
      return {
        action: "updated",
        path: best.rec.file.path,
        title: best.rec.title,
        mergedWith: best.rec.title,
      };
    }

    // fresh memory
    let path = normalizePath(`${this.folder}/${title}.md`);
    let n = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${this.folder}/${title} (${n++}).md`);
    }

    const now = today();
    const tags = Array.from(new Set(["memory", kind, ...(input.tags ?? [])]));
    const links = input.links ?? [];

    const fm = [
      "---",
      `title: "${title.replace(/"/g, "'")}"`,
      "type: memory",
      `kind: ${kind}`,
      "status: active",
      `confidence: ${input.confidence ?? "medium"}`,
      `statement: "${statement.replace(/"/g, "'").replace(/\n/g, " ")}"`,
      `source: ${input.source ?? "claude"}`,
      `created: ${now}`,
      `updated: ${now}`,
      `tags: ${yamlList(tags)}`,
      `links: ${yamlList(links)}`,
      "---",
    ].join("\n");

    let body = `\n\n# ${title}\n\n${statement}\n`;
    if (input.why) body += `\n**Why it matters:** ${input.why}\n`;
    if (links.length) {
      body += `\n## Related\n\n${links.map((l) => `- ${l}`).join("\n")}\n`;
    }

    await this.app.vault.create(path, fm + body);
    return { action: "created", path, title };
  }

  private async updateExisting(
    rec: MemoryRecord,
    input: RememberInput,
    statement: string,
  ): Promise<void> {
    const now = today();
    await this.app.fileManager.processFrontMatter(rec.file, (fm) => {
      fm["statement"] = statement;
      fm["updated"] = now;
      if (input.confidence) fm["confidence"] = input.confidence;
      const tags = new Set<string>(
        Array.isArray(fm["tags"]) ? fm["tags"].map(String) : [],
      );
      tags.add("memory");
      tags.add(String(fm["kind"] ?? "fact"));
      for (const t of input.tags ?? []) tags.add(t);
      fm["tags"] = Array.from(tags);
      const links = new Set<string>(
        Array.isArray(fm["links"]) ? fm["links"].map(String) : [],
      );
      for (const l of input.links ?? []) links.add(l);
      fm["links"] = Array.from(links);
    });

    // append a revision line so history is visible in the note itself
    const raw = await this.app.vault.read(rec.file);
    const stamp = `\n\n> [!note]- Revised ${now}\n> ${statement.replace(/\n/g, "\n> ")}\n`;
    if (!raw.includes(statement)) {
      await this.app.vault.modify(rec.file, raw.trimEnd() + stamp);
    }
  }

  /** Keyword recall across memories, best matches first. */
  recall(query: string, limit = 10, kind?: MemoryKind): MemoryRecord[] {
    const all = this.list().filter((m) => (kind ? m.kind === kind : true));
    if (!query.trim()) return all.slice(0, limit);
    const scored = all
      .map((m) => ({
        m,
        score: Math.max(
          similarity(m.statement, query),
          similarity(m.title, query) * 0.9,
        ),
      }))
      .filter((x) => x.score > 0.02)
      .sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => x.m);
  }

  async forget(titleOrPath: string): Promise<boolean> {
    const rec =
      this.list().find((m) => m.file.path === titleOrPath) ??
      this.list().find(
        (m) => m.title.toLowerCase() === titleOrPath.toLowerCase(),
      );
    if (!rec) return false;
    await this.app.fileManager.trashFile(rec.file);
    return true;
  }

  /**
   * Drop a CLAUDE.md next to the memories so Claude Code picks up the format
   * without being told.
   */
  async writeProtocolFile(): Promise<void> {
    await this.ensureFolder();
    const path = normalizePath(`${this.folder}/CLAUDE.md`);
    const content = `# Memory protocol

This folder is Claude's durable memory for this vault. One memory per file.

## Format

\`\`\`markdown
---
title: "Short name"
type: memory          # always "memory" — this is what makes it a memory
kind: fact            # fact | decision | preference | project | reference | person
status: active
confidence: medium    # low | medium | high
statement: "One sentence, the thing to remember."
source: claude
created: YYYY-MM-DD
updated: YYYY-MM-DD
tags: ["memory", "fact"]
links: ["[[Related Note]]"]
---

# Short name

One sentence, the thing to remember.

**Why it matters:** the reason this is worth keeping.

## Related

- [[Related Note]]
\`\`\`

## Rules

1. **One fact per file.** If you are writing "and also", make a second memory.
2. **Check before writing.** Search this folder first; if a memory already covers
   it, update that file and bump \`updated\` rather than creating a near-duplicate.
3. **Statement is the payload.** Keep it to one sentence a stranger could act on.
   Everything else is supporting detail.
4. **Link out.** Use \`[[wikilinks]]\` to the notes the memory came from.
5. **Prefer durable over situational.** Save what will still be true next month.
   Do not save conversation transcripts here.
6. **Never store secrets.** Credentials belong outside this folder.

## Kinds

| kind | use for |
|---|---|
| \`fact\` | stable truths about the user, their work, their setup |
| \`decision\` | a choice that was made, and why |
| \`preference\` | how the user wants things done |
| \`project\` | ongoing work, goals, constraints |
| \`reference\` | pointers to external resources |
| \`person\` | who someone is and how they relate |

*Maintained by the Claude Bridge plugin. Safe to edit by hand.*
`;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
    } else {
      await this.app.vault.create(path, content);
    }
  }

  /** Compact digest of memories for injection into a prompt. */
  digest(limit = 40): string {
    const all = this.list().slice(0, limit);
    if (all.length === 0) return "";
    const byKind = new Map<string, MemoryRecord[]>();
    for (const m of all) {
      const arr = byKind.get(m.kind) ?? [];
      arr.push(m);
      byKind.set(m.kind, arr);
    }
    const parts: string[] = [];
    for (const [kind, recs] of byKind) {
      parts.push(
        `### ${kind}\n` +
          recs.map((r) => `- ${r.statement || r.title}`).join("\n"),
      );
    }
    return parts.join("\n\n");
  }
}

export function noticeError(e: unknown, prefix = "Claude Bridge"): void {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`${prefix}:`, e);
  new Notice(`${prefix}: ${msg}`);
}
