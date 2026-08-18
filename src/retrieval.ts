import { App, TFile } from "obsidian";

export interface Hit {
  file: TFile;
  score: number;
  excerpt: string;
}

const STOP = new Set(
  ("a an the and or but if then than that this these those is are was were be to of in on at for " +
    "with from by as it its i me my we our you your he she they them do does did have has had " +
    "what which who whom when where why how can could should would will about")
    .split(" "),
);

export function terms(q: string): string[] {
  return q
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
}

/** ~4 characters per token. Deliberately rough; used only for budgeting. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function stripFrontmatter(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, "");
}

export function isExcluded(path: string, excluded: string[]): boolean {
  const p = path.toLowerCase();
  return excluded.some((raw) => {
    const e = raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
    if (!e) return false;
    return p === e || p.startsWith(e + "/") || p.includes("/" + e + "/");
  });
}

function excerptAround(content: string, ts: string[], len = 320): string {
  const lower = content.toLowerCase();
  let at = -1;
  for (const t of ts) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return content.slice(0, len).trim();
  const start = Math.max(0, at - Math.floor(len / 3));
  return (start > 0 ? "…" : "") + content.slice(start, start + len).trim() + "…";
}

export class Retriever {
  constructor(
    private app: App,
    private excluded: () => string[],
  ) {}

  candidates(): TFile[] {
    const ex = this.excluded();
    return this.app.vault
      .getMarkdownFiles()
      .filter((f) => !isExcluded(f.path, ex));
  }

  /**
   * Keyword search across the vault. Title and heading matches are weighted
   * above body matches; tag matches count too.
   */
  async search(query: string, limit = 10): Promise<Hit[]> {
    const ts = terms(query);
    if (ts.length === 0) return [];
    const hits: Hit[] = [];

    for (const file of this.candidates()) {
      const title = file.basename.toLowerCase();
      let score = 0;

      for (const t of ts) {
        if (title.includes(t)) score += 8;
      }

      const cache = this.app.metadataCache.getFileCache(file);
      for (const h of cache?.headings ?? []) {
        const hl = h.heading.toLowerCase();
        for (const t of ts) if (hl.includes(t)) score += 2;
      }
      for (const tag of cache?.tags ?? []) {
        const tl = tag.tag.toLowerCase();
        for (const t of ts) if (tl.includes(t)) score += 2;
      }
      const fm = cache?.frontmatter;
      if (fm) {
        const blob = JSON.stringify(fm).toLowerCase();
        for (const t of ts) if (blob.includes(t)) score += 1.5;
      }

      let content = "";
      if (score > 0 || ts.length <= 6) {
        content = await this.app.vault.cachedRead(file);
        const lower = content.toLowerCase();
        for (const t of ts) {
          let idx = lower.indexOf(t);
          let n = 0;
          while (idx >= 0 && n < 12) {
            n++;
            idx = lower.indexOf(t, idx + t.length);
          }
          score += Math.min(n, 12) * 0.6;
        }
      }

      if (score <= 0) continue;
      // mild length normalisation so huge notes don't dominate
      score = score / (1 + Math.log10(Math.max(content.length, 400) / 400));
      hits.push({
        file,
        score,
        excerpt: excerptAround(stripFrontmatter(content), ts),
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  async read(file: TFile, strip: boolean): Promise<string> {
    const raw = await this.app.vault.cachedRead(file);
    return strip ? stripFrontmatter(raw).trim() : raw;
  }

  byPath(path: string): TFile | null {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  /** Resolve a wikilink-style name or a full path to a file. */
  resolve(nameOrPath: string): TFile | null {
    const direct = this.byPath(nameOrPath);
    if (direct) return direct;
    const withExt = this.byPath(
      nameOrPath.endsWith(".md") ? nameOrPath : nameOrPath + ".md",
    );
    if (withExt) return withExt;
    const target = nameOrPath.replace(/\.md$/, "").toLowerCase();
    return (
      this.app.vault
        .getMarkdownFiles()
        .find((f) => f.basename.toLowerCase() === target) ?? null
    );
  }
}
