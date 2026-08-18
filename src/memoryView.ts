import { ItemView, WorkspaceLeaf, Notice, setIcon, Modal, Setting } from "obsidian";
import type ClaudeBridgePlugin from "./main";
import type { MemoryKind } from "./settings";
import { noticeError, type MemoryRecord } from "./memory";

export const MEMORY_VIEW = "claude-bridge-memory";

const KINDS: MemoryKind[] = [
  "fact",
  "decision",
  "preference",
  "project",
  "reference",
  "person",
];

export class MemoryView extends ItemView {
  private plugin: ClaudeBridgePlugin;
  private listEl!: HTMLElement;
  private countEl!: HTMLElement;
  private query = "";
  private kindFilter: MemoryKind | "all" = "all";

  constructor(leaf: WorkspaceLeaf, plugin: ClaudeBridgePlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return MEMORY_VIEW;
  }
  getDisplayText() {
    return "Claude memory";
  }
  getIcon() {
    return "brain";
  }

  async onOpen() {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("cb-memory");

    const header = root.createDiv({ cls: "cb-chat-header" });
    header.createSpan({ text: "Claude memory", cls: "cb-chat-title" });
    const sp = header.createDiv();
    sp.style.flex = "1";

    const addBtn = header.createEl("button", { cls: "cb-icon-btn" });
    setIcon(addBtn, "plus");
    addBtn.ariaLabel = "New memory";
    addBtn.onclick = () => new NewMemoryModal(this.plugin, () => this.render()).open();

    const refreshBtn = header.createEl("button", { cls: "cb-icon-btn" });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.ariaLabel = "Refresh";
    refreshBtn.onclick = () => this.render();

    const controls = root.createDiv({ cls: "cb-mem-controls" });
    const search = controls.createEl("input", {
      cls: "cb-mem-search",
      attr: { type: "text", placeholder: "Search memories…" },
    });
    search.addEventListener("input", () => {
      this.query = search.value;
      this.render();
    });

    const select = controls.createEl("select", { cls: "cb-mem-kind" });
    select.createEl("option", { text: "all kinds", value: "all" });
    for (const k of KINDS) select.createEl("option", { text: k, value: k });
    select.addEventListener("change", () => {
      this.kindFilter = select.value as MemoryKind | "all";
      this.render();
    });

    this.countEl = root.createDiv({ cls: "cb-mem-count" });
    this.listEl = root.createDiv({ cls: "cb-mem-list" });

    this.registerEvent(this.app.metadataCache.on("changed", () => this.render()));
    this.registerEvent(this.app.vault.on("delete", () => this.render()));

    this.render();
  }

  render() {
    if (!this.listEl) return;
    this.listEl.empty();

    let records: MemoryRecord[] = this.query.trim()
      ? this.plugin.memory.recall(this.query, 200)
      : this.plugin.memory.list();

    if (this.kindFilter !== "all") {
      records = records.filter((r) => r.kind === this.kindFilter);
    }

    this.countEl.setText(
      records.length === 0
        ? "No memories yet."
        : `${records.length} memor${records.length === 1 ? "y" : "ies"}`,
    );

    for (const rec of records) {
      const row = this.listEl.createDiv({ cls: "cb-mem-row" });

      const top = row.createDiv({ cls: "cb-mem-top" });
      top.createSpan({ cls: `cb-badge cb-badge-${rec.kind}`, text: rec.kind });
      const titleEl = top.createEl("a", { cls: "cb-mem-title", text: rec.title });
      titleEl.onclick = (e) => {
        e.preventDefault();
        void this.app.workspace.getLeaf(false).openFile(rec.file);
      };

      const sp = top.createDiv();
      sp.style.flex = "1";

      const del = top.createEl("button", { cls: "cb-icon-btn cb-danger" });
      setIcon(del, "trash-2");
      del.ariaLabel = "Forget this";
      del.onclick = async () => {
        try {
          await this.plugin.memory.forget(rec.file.path);
          new Notice(`Forgot "${rec.title}"`);
          this.render();
        } catch (e) {
          noticeError(e);
        }
      };

      if (rec.statement) {
        row.createDiv({ cls: "cb-mem-statement", text: rec.statement });
      }

      const meta = row.createDiv({ cls: "cb-mem-meta" });
      const bits: string[] = [];
      if (rec.updated) bits.push(rec.updated);
      if (rec.confidence) bits.push(rec.confidence);
      if (rec.source) bits.push(rec.source);
      meta.setText(bits.join(" · "));
    }
  }
}

class NewMemoryModal extends Modal {
  private statement = "";
  private title = "";
  private kind: MemoryKind;
  private why = "";

  constructor(
    private plugin: ClaudeBridgePlugin,
    private onDone: () => void,
  ) {
    super(plugin.app);
    this.kind = plugin.settings.memoryDefaultKind;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "New memory" });

    new Setting(contentEl)
      .setName("Statement")
      .setDesc("One sentence — the thing worth remembering.")
      .addTextArea((t) => {
        t.inputEl.rows = 3;
        t.inputEl.style.width = "100%";
        t.onChange((v) => (this.statement = v));
      });

    new Setting(contentEl)
      .setName("Title")
      .setDesc("Optional — derived from the statement if left blank.")
      .addText((t) => t.onChange((v) => (this.title = v)));

    new Setting(contentEl).setName("Kind").addDropdown((d) => {
      for (const k of KINDS) d.addOption(k, k);
      d.setValue(this.kind).onChange((v) => (this.kind = v as MemoryKind));
    });

    new Setting(contentEl)
      .setName("Why it matters")
      .setDesc("Optional.")
      .addText((t) => t.onChange((v) => (this.why = v)));

    new Setting(contentEl).addButton((b) =>
      b
        .setCta()
        .setButtonText("Save")
        .onClick(async () => {
          try {
            const res = await this.plugin.memory.remember({
              statement: this.statement,
              title: this.title || undefined,
              kind: this.kind,
              why: this.why || undefined,
              source: "manual",
            });
            new Notice(`Memory ${res.action}: ${res.title}`);
            this.close();
            this.onDone();
          } catch (e) {
            noticeError(e);
          }
        }),
    );
  }

  onClose() {
    this.contentEl.empty();
  }
}
