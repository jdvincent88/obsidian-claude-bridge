import {
  ItemView,
  WorkspaceLeaf,
  MarkdownRenderer,
  Notice,
  setIcon,
  normalizePath,
  TFile,
} from "obsidian";
import type ClaudeBridgePlugin from "./main";
import { streamMessage, type ChatMessage } from "./anthropic";
import { estimateTokens } from "./retrieval";
import { noticeError } from "./memory";

export const CHAT_VIEW = "claude-bridge-chat";

interface Turn extends ChatMessage {
  citations?: string[];
}

export class ChatView extends ItemView {
  private plugin: ClaudeBridgePlugin;
  private turns: Turn[] = [];
  private listEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private statusEl!: HTMLElement;
  private sendBtn!: HTMLButtonElement;
  private abort: AbortController | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: ClaudeBridgePlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return CHAT_VIEW;
  }
  getDisplayText() {
    return "Claude";
  }
  getIcon() {
    return "message-square";
  }

  async onOpen() {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("cb-chat");

    const header = root.createDiv({ cls: "cb-chat-header" });
    header.createSpan({ text: "Claude", cls: "cb-chat-title" });
    const spacer = header.createDiv();
    spacer.style.flex = "1";

    const saveBtn = header.createEl("button", { cls: "cb-icon-btn" });
    setIcon(saveBtn, "save");
    saveBtn.ariaLabel = "Save conversation as a note";
    saveBtn.onclick = () => void this.saveConversation();

    const clearBtn = header.createEl("button", { cls: "cb-icon-btn" });
    setIcon(clearBtn, "trash-2");
    clearBtn.ariaLabel = "Clear conversation";
    clearBtn.onclick = () => {
      this.turns = [];
      this.listEl.empty();
      this.setStatus("");
    };

    this.listEl = root.createDiv({ cls: "cb-chat-list" });

    const footer = root.createDiv({ cls: "cb-chat-footer" });
    this.statusEl = footer.createDiv({ cls: "cb-chat-status" });

    const inputRow = footer.createDiv({ cls: "cb-chat-inputrow" });
    this.inputEl = inputRow.createEl("textarea", {
      cls: "cb-chat-input",
      attr: { rows: "3", placeholder: "Ask about your vault…  (Enter to send, Shift+Enter for a newline)" },
    });
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void this.send();
      }
    });

    this.sendBtn = inputRow.createEl("button", { cls: "cb-send-btn", text: "Send" });
    this.sendBtn.onclick = () => void this.send();

    if (!this.plugin.settings.apiKey) {
      this.setStatus("No API key set — add one in Settings → Claude Bridge.");
    }
  }

  async onClose() {
    this.abort?.abort();
  }

  private setStatus(text: string) {
    this.statusEl.setText(text);
  }

  private bubble(role: "user" | "assistant"): HTMLElement {
    const wrap = this.listEl.createDiv({ cls: `cb-turn cb-${role}` });
    wrap.createDiv({ cls: "cb-role", text: role === "user" ? "You" : "Claude" });
    const body = wrap.createDiv({ cls: "cb-body" });
    this.listEl.scrollTop = this.listEl.scrollHeight;
    return body;
  }

  private async renderMd(md: string, el: HTMLElement) {
    el.empty();
    await MarkdownRenderer.render(this.app, md, el, "", this);
  }

  private async send() {
    const question = this.inputEl.value.trim();
    if (!question) return;
    if (this.abort) {
      new Notice("Still answering — press Stop first.");
      return;
    }
    if (!this.plugin.settings.apiKey) {
      new Notice("Add an Anthropic API key in Settings → Claude Bridge.");
      return;
    }

    this.inputEl.value = "";
    this.turns.push({ role: "user", content: question });
    await this.renderMd(question, this.bubble("user"));

    // ---- gather context -------------------------------------------------
    const s = this.plugin.settings;
    this.setStatus("Searching vault…");
    const hits = await this.plugin.retriever.search(question, s.chatContextNotes);

    let contextBlock = "";
    const citations: string[] = [];
    let used = 0;
    for (const h of hits) {
      const text = await this.plugin.retriever.read(h.file, true);
      const trimmed = text.slice(0, 6000);
      const cost = estimateTokens(trimmed);
      if (used + cost > 40000) break;
      used += cost;
      citations.push(h.file.basename);
      contextBlock += `\n\n<note path="${h.file.path}" title="${h.file.basename}">\n${trimmed}\n</note>`;
    }

    let memoryBlock = "";
    if (s.includeMemoriesInChat) {
      const digest = this.plugin.memory.digest(40);
      if (digest) memoryBlock = `\n\n<memory>\n${digest}\n</memory>`;
    }

    const system =
      s.systemPrompt +
      (memoryBlock
        ? "\n\nDurable memories about this user and their work:" + memoryBlock
        : "") +
      (contextBlock
        ? "\n\nRelevant notes retrieved from the vault:" + contextBlock
        : "\n\n(No vault notes matched this question.)");

    // ---- stream ---------------------------------------------------------
    const bodyEl = this.bubble("assistant");
    bodyEl.setText("…");
    this.abort = new AbortController();
    this.sendBtn.setText("Stop");
    this.sendBtn.onclick = () => this.abort?.abort();
    this.setStatus(
      `${citations.length} note${citations.length === 1 ? "" : "s"} in context · ~${used.toLocaleString()} tokens`,
    );

    let acc = "";
    try {
      await streamMessage({
        apiKey: s.apiKey,
        model: s.model,
        maxTokens: s.maxTokens,
        temperature: s.temperature,
        system,
        messages: this.turns.map((t) => ({ role: t.role, content: t.content })),
        signal: this.abort.signal,
        onText: (d) => {
          acc += d;
          bodyEl.setText(acc);
          this.listEl.scrollTop = this.listEl.scrollHeight;
        },
      });
    } catch (e) {
      if ((e as Error)?.name === "AbortError") {
        acc += "\n\n*(stopped)*";
      } else {
        noticeError(e);
        acc = acc || `**Error:** ${(e as Error).message}`;
      }
    } finally {
      this.abort = null;
      this.sendBtn.setText("Send");
      this.sendBtn.onclick = () => void this.send();
    }

    this.turns.push({ role: "assistant", content: acc, citations });
    await this.renderMd(acc, bodyEl);

    if (citations.length) {
      const cites = bodyEl.createDiv({ cls: "cb-cites" });
      cites.createSpan({ text: "Sources: ", cls: "cb-cites-label" });
      citations.forEach((c, i) => {
        if (i > 0) cites.createSpan({ text: " · " });
        const a = cites.createEl("a", { text: c, cls: "cb-cite" });
        a.onclick = (e) => {
          e.preventDefault();
          const f = this.plugin.retriever.resolve(c);
          if (f) void this.app.workspace.getLeaf(false).openFile(f);
        };
      });
    }

    // offer to distil the answer into a memory
    const actions = bodyEl.createDiv({ cls: "cb-actions" });
    const rememberBtn = actions.createEl("button", {
      text: "Remember this",
      cls: "cb-mini-btn",
    });
    rememberBtn.onclick = async () => {
      try {
        const res = await this.plugin.memory.remember({
          statement: acc.split("\n").filter(Boolean)[0]?.slice(0, 400) ?? acc.slice(0, 400),
          source: "claude-chat",
          links: citations.map((c) => `[[${c}]]`),
          why: `Captured from a chat about: ${question.slice(0, 120)}`,
        });
        new Notice(`Memory ${res.action}: ${res.title}`);
      } catch (e) {
        noticeError(e);
      }
    };
  }

  private async saveConversation() {
    if (this.turns.length === 0) {
      new Notice("Nothing to save yet.");
      return;
    }
    const s = this.plugin.settings;
    const folder = s.chatSaveFolder.trim() || "Memory/Conversations";
    await this.plugin.memory.ensureFolder(folder);

    const first = this.turns[0]?.content ?? "Conversation";
    const title = first
      .replace(/[:\\/|?*<>"#^[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;

    let path = normalizePath(`${folder}/${stamp} ${title}.md`);
    let n = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${folder}/${stamp} ${title} (${n++}).md`);
    }

    const cited = Array.from(
      new Set(this.turns.flatMap((t) => t.citations ?? [])),
    );

    const fm = [
      "---",
      `title: "${title.replace(/"/g, "'")}"`,
      "type: conversation",
      "status: reference",
      `model: ${s.model}`,
      `created: ${stamp}`,
      `tags: ["conversation", "claude"]`,
      `links: [${cited.map((c) => `"[[${c}]]"`).join(", ")}]`,
      "---",
      "",
      `# ${title}`,
      "",
    ].join("\n");

    const body = this.turns
      .map((t) => `## ${t.role === "user" ? "You" : "Claude"}\n\n${t.content}`)
      .join("\n\n");

    const related = cited.length
      ? `\n\n## Related\n\n${cited.map((c) => `- [[${c}]]`).join("\n")}\n`
      : "";

    const file = await this.app.vault.create(path, fm + body + related);
    new Notice(`Saved to ${path}`);
    if (file instanceof TFile) {
      void this.app.workspace.getLeaf(false).openFile(file);
    }
  }
}
