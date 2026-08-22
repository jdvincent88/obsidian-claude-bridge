import {
  Plugin,
  Notice,
  WorkspaceLeaf,
  MarkdownView,
  FileSystemAdapter,
  normalizePath,
} from "obsidian";
import { BRIDGE_SOURCE } from "./bridgeSource";
import {
  ClaudeBridgeSettingTab,
  DEFAULT_SETTINGS,
  randomToken,
  type ClaudeBridgeSettings,
} from "./settings";
import {
  fromPersisted,
  toPersisted,
  SECRET_LABELS,
  type SecretField,
} from "./secrets";
import { MemoryStore, noticeError } from "./memory";
import { Retriever } from "./retrieval";
import { ChatView, CHAT_VIEW } from "./chatView";
import { MemoryView, MEMORY_VIEW } from "./memoryView";
import { ContextPackerModal } from "./contextPacker";
import { McpServer } from "./mcpServer";

export default class ClaudeBridgePlugin extends Plugin {
  declare settings: ClaudeBridgeSettings;
  memory!: MemoryStore;
  retriever!: Retriever;
  mcp!: McpServer;

  /** Ciphertext that would not decrypt this session; preserved across saves. */
  private unreadableSecrets: Partial<Record<SecretField, string>> = {};

  async onload() {
    await this.loadSettings();

    this.memory = new MemoryStore(this.app, () => this.settings);
    this.retriever = new Retriever(
      this.app,
      () => this.settings.packerExcludeFolders,
    );
    this.mcp = new McpServer(this);

    /* ------------------------------------------------------------- views */
    this.registerView(CHAT_VIEW, (leaf: WorkspaceLeaf) => new ChatView(leaf, this));
    this.registerView(MEMORY_VIEW, (leaf: WorkspaceLeaf) => new MemoryView(leaf, this));

    this.addRibbonIcon("message-square", "Claude chat", () => void this.openView(CHAT_VIEW));
    this.addRibbonIcon("brain", "Claude memory", () => void this.openView(MEMORY_VIEW));

    /* ---------------------------------------------------------- commands */
    this.addCommand({
      id: "open-chat",
      name: "Open Claude chat",
      callback: () => void this.openView(CHAT_VIEW),
    });

    this.addCommand({
      id: "open-memory",
      name: "Open memory browser",
      callback: () => void this.openView(MEMORY_VIEW),
    });

    this.addCommand({
      id: "pack-context",
      name: "Pack vault context…",
      callback: () => new ContextPackerModal(this).open(),
    });

    this.addCommand({
      id: "remember-selection",
      name: "Remember selection",
      editorCallback: async (editor) => {
        const sel = editor.getSelection().trim();
        if (!sel) {
          new Notice("Select some text first.");
          return;
        }
        const file = this.app.workspace.getActiveFile();
        try {
          const res = await this.memory.remember({
            statement: sel.slice(0, 600),
            source: "selection",
            links: file ? [`[[${file.basename}]]`] : [],
          });
          new Notice(`Memory ${res.action}: ${res.title}`);
        } catch (e) {
          noticeError(e);
        }
      },
    });

    this.addCommand({
      id: "remember-note",
      name: "Remember this note's summary",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (checking) return true;
        void (async () => {
          const file = view.file!;
          const cache = this.app.metadataCache.getFileCache(file);
          const summary =
            (cache?.frontmatter?.["summary"] as string | undefined) ??
            (await this.app.vault.cachedRead(file))
              .replace(/^---\n[\s\S]*?\n---\n/, "")
              .split("\n")
              .map((l) => l.trim())
              .filter((l) => l && !l.startsWith("#"))[0];
          if (!summary) {
            new Notice("Nothing summarisable in this note.");
            return;
          }
          try {
            const res = await this.memory.remember({
              statement: summary.slice(0, 600),
              title: file.basename,
              source: "note",
              links: [`[[${file.basename}]]`],
            });
            new Notice(`Memory ${res.action}: ${res.title}`);
          } catch (e) {
            noticeError(e);
          }
        })();
        return true;
      },
    });

    this.addCommand({
      id: "write-protocol",
      name: "Write memory protocol file",
      callback: async () => {
        try {
          await this.memory.writeProtocolFile();
          new Notice("Memory protocol written.");
        } catch (e) {
          noticeError(e);
        }
      },
    });

    this.addCommand({
      id: "copy-mcp-config",
      name: "Copy Claude Desktop MCP config",
      callback: async () => {
        await navigator.clipboard.writeText(await this.mcpConfigSnippet());
        new Notice("Config copied — paste into claude_desktop_config.json");
      },
    });

    /* --------------------------------------------------------- settings */
    this.addSettingTab(new ClaudeBridgeSettingTab(this.app, this));

    /* ------------------------------------------------------------ start */
    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        if (this.settings.writeProtocolFile) {
          await this.memory.writeProtocolFile().catch(() => {
            /* folder may not be writable yet; not fatal */
          });
        }
        if (this.settings.mcpEnabled) {
          await this.restartMcp();
        }
      })();
    });
  }

  async onunload() {
    await this.mcp?.stop();
  }

  async openView(type: string) {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(type);
    if (existing.length > 0) {
      await workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type, active: true });
    await workspace.revealLeaf(leaf);
  }

  async restartMcp() {
    try {
      await this.mcp.stop();
      if (!this.settings.mcpEnabled) return;
      if (!this.settings.mcpToken) {
        this.settings.mcpToken = randomToken();
        await this.saveSettings();
      }
      await this.ensureBridgeScript();
      await this.mcp.start();
      new Notice(`Claude Bridge MCP listening on 127.0.0.1:${this.settings.mcpPort}`);
    } catch {
      /* start() already surfaced a Notice */
    }
  }

  /** Vault-relative path of the stdio bridge script. */
  private bridgeRelPath(): string {
    return normalizePath(
      `${this.app.vault.configDir}/plugins/${this.manifest.id}/claude-bridge-stdio.mjs`,
    );
  }

  /**
   * The community plugin installer only ships main.js, manifest.json and
   * styles.css, so the bridge script is embedded in the bundle and written
   * out here. Rewritten whenever the embedded copy changes.
   */
  async ensureBridgeScript(): Promise<string> {
    const rel = this.bridgeRelPath();
    const adapter = this.app.vault.adapter;
    let current: string | null = null;
    if (await adapter.exists(rel)) {
      current = await adapter.read(rel).catch(() => null);
    }
    if (current !== BRIDGE_SOURCE) {
      await adapter.write(rel, BRIDGE_SOURCE);
    }
    return rel;
  }

  /** Absolute path, needed because Claude Desktop spawns node from elsewhere. */
  private absolutePath(relPath: string): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getFullPath(relPath).replace(/\\/g, "/");
    }
    return relPath;
  }

  /** JSON block the user pastes into claude_desktop_config.json. */
  async mcpConfigSnippet(): Promise<string> {
    const rel = await this.ensureBridgeScript();
    return JSON.stringify(
      {
        mcpServers: {
          "obsidian-vault": {
            command: "node",
            args: [this.absolutePath(rel)],
            env: {
              CLAUDE_BRIDGE_URL: `http://127.0.0.1:${this.settings.mcpPort}`,
              CLAUDE_BRIDGE_TOKEN: this.settings.mcpToken,
            },
          },
        },
      },
      null,
      2,
    );
  }

  async loadSettings() {
    const raw = ((await this.loadData()) ?? {}) as Record<string, unknown>;

    // Decrypts the credential fields in place; see src/secrets.ts.
    const { failed, preserved, needsMigration } = fromPersisted(raw);
    this.unreadableSecrets = preserved;

    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);

    for (const field of failed) {
      new Notice(
        `Claude Bridge: the stored ${SECRET_LABELS[field]} could not be decrypted on ` +
          `this machine — it was encrypted under a different OS user account. ` +
          `Re-enter it in settings.`,
        10000,
      );
    }

    // A secret was sitting in plaintext (older install, or a save made while
    // safeStorage was down). Rewrite it encrypted now.
    if (needsMigration) await this.saveSettings();
  }

  async saveSettings() {
    await this.saveData(
      toPersisted(
        this.settings as unknown as Record<string, unknown>,
        this.unreadableSecrets,
      ),
    );
  }
}
