import {
  App,
  Modal,
  Notice,
  Setting,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import type ClaudeBridgePlugin from "./main";
import { estimateTokens, isExcluded } from "./retrieval";
import { noticeError } from "./memory";

type Source = "search" | "folder" | "tag" | "current" | "vault";

export interface PackResult {
  text: string;
  tokens: number;
  included: string[];
  skipped: string[];
}

export class ContextPacker {
  constructor(
    private app: App,
    private plugin: ClaudeBridgePlugin,
  ) {}

  private excluded(): string[] {
    return this.plugin.settings.packerExcludeFolders;
  }

  async collect(source: Source, arg: string): Promise<TFile[]> {
    const ex = this.excluded();
    const all = this.app.vault.getMarkdownFiles().filter((f) => !isExcluded(f.path, ex));

    switch (source) {
      case "vault":
        return all;

      case "current": {
        const f = this.app.workspace.getActiveFile();
        return f && !isExcluded(f.path, ex) ? [f] : [];
      }

      case "folder": {
        const target = normalizePath(arg.trim());
        if (!target) return [];
        const folder = this.app.vault.getAbstractFileByPath(target);
        if (!(folder instanceof TFolder)) return [];
        return all.filter(
          (f) => f.path === target || f.path.startsWith(target + "/"),
        );
      }

      case "tag": {
        const want = arg.trim().replace(/^#/, "").toLowerCase();
        if (!want) return [];
        return all.filter((f) => {
          const c = this.app.metadataCache.getFileCache(f);
          const inline = (c?.tags ?? []).some((t) =>
            t.tag.replace(/^#/, "").toLowerCase().startsWith(want),
          );
          const fmTags = c?.frontmatter?.["tags"];
          const inFm = Array.isArray(fmTags)
            ? fmTags.some((t) => String(t).toLowerCase().startsWith(want))
            : typeof fmTags === "string"
              ? fmTags.toLowerCase().includes(want)
              : false;
          return inline || inFm;
        });
      }

      case "search": {
        const hits = await this.plugin.retriever.search(arg, 500);
        return hits.map((h) => h.file);
      }
    }
  }

  async pack(
    files: TFile[],
    opts: { budget: number; strip: boolean; includeMemories: boolean },
  ): Promise<PackResult> {
    const included: string[] = [];
    const skipped: string[] = [];
    const chunks: string[] = [];
    let tokens = 0;

    const header =
      `<vault_context generated="${new Date().toISOString().slice(0, 10)}" ` +
      `vault="${this.app.vault.getName()}">`;
    chunks.push(header);
    tokens += estimateTokens(header);

    if (opts.includeMemories) {
      const digest = this.plugin.memory.digest(60);
      if (digest) {
        const block = `\n<memory>\n${digest}\n</memory>`;
        chunks.push(block);
        tokens += estimateTokens(block);
      }
    }

    for (const f of files) {
      const raw = await this.plugin.retriever.read(f, opts.strip);
      const text = raw.trim();
      if (!text) {
        skipped.push(f.path);
        continue;
      }
      const block = `\n<note path="${f.path}" title="${f.basename}">\n${text}\n</note>`;
      const cost = estimateTokens(block);
      if (tokens + cost > opts.budget) {
        skipped.push(f.path);
        continue;
      }
      chunks.push(block);
      tokens += cost;
      included.push(f.path);
    }

    chunks.push("\n</vault_context>");
    return { text: chunks.join("\n"), tokens, included, skipped };
  }
}

export class ContextPackerModal extends Modal {
  private source: Source = "search";
  private arg = "";
  private budget: number;
  private strip: boolean;
  private includeMemories = true;
  private previewEl!: HTMLElement;
  private result: PackResult | null = null;

  constructor(private plugin: ClaudeBridgePlugin) {
    super(plugin.app);
    this.budget = plugin.settings.packerTokenBudget;
    this.strip = plugin.settings.packerStripFrontmatter;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("cb-packer");
    contentEl.createEl("h3", { text: "Pack vault context" });
    contentEl.createEl("p", {
      cls: "setting-item-description",
      text:
        "Builds a token-budgeted bundle you can paste into claude.ai or hand to Claude Code.",
    });

    let argSetting: Setting;

    new Setting(contentEl).setName("Source").addDropdown((d) => {
      d.addOption("search", "Search query");
      d.addOption("folder", "Folder");
      d.addOption("tag", "Tag");
      d.addOption("current", "Current note");
      d.addOption("vault", "Whole vault");
      d.setValue(this.source).onChange((v) => {
        this.source = v as Source;
        const needsArg = ["search", "folder", "tag"].includes(this.source);
        argSetting.settingEl.toggle(needsArg);
      });
    });

    argSetting = new Setting(contentEl)
      .setName("Query / path / tag")
      .addText((t) =>
        t.setPlaceholder("e.g. catering pricing").onChange((v) => (this.arg = v)),
      );

    new Setting(contentEl)
      .setName("Token budget")
      .addText((t) =>
        t.setValue(String(this.budget)).onChange((v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n > 0) this.budget = n;
        }),
      );

    new Setting(contentEl)
      .setName("Strip frontmatter")
      .addToggle((t) => t.setValue(this.strip).onChange((v) => (this.strip = v)));

    new Setting(contentEl)
      .setName("Include memories")
      .addToggle((t) =>
        t.setValue(this.includeMemories).onChange((v) => (this.includeMemories = v)),
      );

    new Setting(contentEl).addButton((b) =>
      b.setButtonText("Build bundle").setCta().onClick(() => void this.build()),
    );

    this.previewEl = contentEl.createDiv({ cls: "cb-packer-preview" });

    const actions = contentEl.createDiv({ cls: "cb-packer-actions" });

    const copyBtn = actions.createEl("button", { text: "Copy to clipboard" });
    copyBtn.onclick = async () => {
      if (!this.result) return new Notice("Build the bundle first.");
      await navigator.clipboard.writeText(this.result.text);
      new Notice(`Copied ~${this.result.tokens.toLocaleString()} tokens`);
    };

    const saveBtn = actions.createEl("button", { text: "Save as note" });
    saveBtn.onclick = async () => {
      if (!this.result) return new Notice("Build the bundle first.");
      try {
        const folder = "Memory/Context Bundles";
        await this.plugin.memory.ensureFolder(folder);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const path = normalizePath(`${folder}/context-${stamp}.md`);
        await this.app.vault.create(
          path,
          `---\ntitle: "Context bundle ${stamp}"\ntype: context-bundle\ntokens: ${this.result.tokens}\nnotes: ${this.result.included.length}\n---\n\n` +
            "````\n" +
            this.result.text +
            "\n````\n",
        );
        new Notice(`Saved ${path}`);
      } catch (e) {
        noticeError(e);
      }
    };
  }

  private async build() {
    try {
      this.previewEl.setText("Collecting…");
      const packer = new ContextPacker(this.app, this.plugin);
      const files = await packer.collect(this.source, this.arg);
      if (files.length === 0) {
        this.previewEl.setText("No notes matched.");
        this.result = null;
        return;
      }
      this.result = await packer.pack(files, {
        budget: this.budget,
        strip: this.strip,
        includeMemories: this.includeMemories,
      });

      this.previewEl.empty();
      const r = this.result;
      this.previewEl.createDiv({
        cls: "cb-packer-stat",
        text: `${r.included.length} notes packed · ~${r.tokens.toLocaleString()} tokens`,
      });
      if (r.skipped.length) {
        this.previewEl.createDiv({
          cls: "cb-packer-warn",
          text: `${r.skipped.length} note(s) left out — over budget or empty.`,
        });
      }
      const list = this.previewEl.createEl("ul", { cls: "cb-packer-list" });
      for (const p of r.included.slice(0, 25)) list.createEl("li", { text: p });
      if (r.included.length > 25) {
        list.createEl("li", { text: `…and ${r.included.length - 25} more` });
      }
    } catch (e) {
      noticeError(e);
      this.previewEl.setText("Failed — see console.");
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}
