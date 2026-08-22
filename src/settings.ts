import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import { isEncryptionAvailable } from "./secrets";
import type ClaudeBridgePlugin from "./main";

export type MemoryKind =
  | "fact"
  | "decision"
  | "preference"
  | "project"
  | "reference"
  | "person";

export interface ClaudeBridgeSettings {
  /* memory */
  memoryFolder: string;
  memoryDedupeThreshold: number; // 0..1 similarity above which we merge instead of create
  memoryDefaultKind: MemoryKind;
  writeProtocolFile: boolean;

  /* chat */
  apiKey: string;
  model: string;
  maxTokens: number;
  temperature: number;
  systemPrompt: string;
  chatContextNotes: number;
  chatSaveFolder: string;
  includeMemoriesInChat: boolean;

  /* context packer */
  packerTokenBudget: number;
  packerStripFrontmatter: boolean;
  packerExcludeFolders: string[];

  /* mcp bridge */
  mcpEnabled: boolean;
  mcpPort: number;
  mcpToken: string;
  mcpAllowWrites: boolean;
}

export const DEFAULT_SETTINGS: ClaudeBridgeSettings = {
  memoryFolder: "Memory",
  memoryDedupeThreshold: 0.72,
  memoryDefaultKind: "fact",
  writeProtocolFile: true,

  apiKey: "",
  model: "claude-sonnet-5",
  maxTokens: 4096,
  temperature: 1,
  systemPrompt:
    "You are answering from the user's Obsidian vault. Ground every claim in the supplied notes. " +
    "Cite notes inline as [[Note Title]]. If the notes do not contain the answer, say so plainly " +
    "rather than guessing.",
  chatContextNotes: 8,
  chatSaveFolder: "Memory/Conversations",
  includeMemoriesInChat: true,

  packerTokenBudget: 60000,
  packerStripFrontmatter: true,
  packerExcludeFolders: ["99-Private", ".smart-env", ".obsidian"],

  mcpEnabled: false,
  mcpPort: 22360,
  mcpToken: "",
  mcpAllowWrites: true,
};

/** Models offered in the dropdown. Kept short and current. */
export const MODELS: Record<string, string> = {
  "claude-opus-5": "Opus 5 — most capable",
  "claude-sonnet-5": "Sonnet 5 — balanced (recommended)",
  "claude-haiku-4-5-20251001": "Haiku 4.5 — fastest / cheapest",
};

export function randomToken(): string {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export class ClaudeBridgeSettingTab extends PluginSettingTab {
  plugin: ClaudeBridgePlugin;

  constructor(app: App, plugin: ClaudeBridgePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    /* ---------------------------------------------------------------- memory */
    new Setting(containerEl).setName("Memory").setHeading();

    new Setting(containerEl)
      .setName("Memory folder")
      .setDesc("Where durable memories are stored. Created on demand.")
      .addText((t) =>
        t
          .setPlaceholder("Memory")
          .setValue(this.plugin.settings.memoryFolder)
          .onChange(async (v) => {
            this.plugin.settings.memoryFolder = v.trim() || "Memory";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Default memory kind")
      .setDesc("Used when a memory is saved without an explicit kind.")
      .addDropdown((d) => {
        for (const k of [
          "fact",
          "decision",
          "preference",
          "project",
          "reference",
          "person",
        ]) {
          d.addOption(k, k);
        }
        d.setValue(this.plugin.settings.memoryDefaultKind).onChange(async (v) => {
          this.plugin.settings.memoryDefaultKind = v as MemoryKind;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Duplicate threshold")
      .setDesc(
        "How similar a new memory must be to an existing one before it updates it instead of creating a second copy. Higher = stricter.",
      )
      .addSlider((s) =>
        s
          .setLimits(0.4, 0.95, 0.01)
          .setValue(this.plugin.settings.memoryDedupeThreshold)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.memoryDedupeThreshold = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Write protocol file")
      .setDesc(
        "Keep a CLAUDE.md in the memory folder describing the memory format, so Claude Code picks up the conventions automatically.",
      )
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.writeProtocolFile)
          .onChange(async (v) => {
            this.plugin.settings.writeProtocolFile = v;
            await this.plugin.saveSettings();
            if (v) await this.plugin.memory.writeProtocolFile();
          }),
      );

    /* ------------------------------------------------------------------ chat */
    new Setting(containerEl).setName("Chat").setHeading();

    new Setting(containerEl)
      .setName("Anthropic API key")
      .setDesc(
        isEncryptionAvailable()
          ? "Encrypted with your operating system's credential store before it is " +
              "written to this vault's plugin data, and readable only by this OS user " +
              "account. Leave empty if you only use the memory layer and context packer."
          : "Warning: your operating system's credential store is unavailable, so this " +
              "key is stored as plain text in this vault's plugin data. Leave empty if " +
              "you only use the memory layer and context packer.",
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("sk-ant-...")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (v) => {
            this.plugin.settings.apiKey = v.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl).setName("Model").addDropdown((d) => {
      for (const [id, label] of Object.entries(MODELS)) d.addOption(id, label);
      d.setValue(this.plugin.settings.model).onChange(async (v) => {
        this.plugin.settings.model = v;
        await this.plugin.saveSettings();
      });
    });

    new Setting(containerEl)
      .setName("Max response tokens")
      .addText((t) =>
        t
          .setValue(String(this.plugin.settings.maxTokens))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!Number.isNaN(n) && n > 0) {
              this.plugin.settings.maxTokens = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Notes retrieved per question")
      .setDesc("How many vault notes are pulled in as context for each message.")
      .addSlider((s) =>
        s
          .setLimits(0, 20, 1)
          .setValue(this.plugin.settings.chatContextNotes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.chatContextNotes = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Include memories in chat context")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.includeMemoriesInChat)
          .onChange(async (v) => {
            this.plugin.settings.includeMemoriesInChat = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("System prompt")
      .addTextArea((t) => {
        t.inputEl.rows = 5;
        t.inputEl.style.width = "100%";
        t.setValue(this.plugin.settings.systemPrompt).onChange(async (v) => {
          this.plugin.settings.systemPrompt = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Save conversations to")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.chatSaveFolder)
          .onChange(async (v) => {
            this.plugin.settings.chatSaveFolder = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    /* ---------------------------------------------------------------- packer */
    new Setting(containerEl).setName("Context packer").setHeading();

    new Setting(containerEl)
      .setName("Token budget")
      .setDesc("Packing stops once the bundle reaches this estimated size.")
      .addText((t) =>
        t
          .setValue(String(this.plugin.settings.packerTokenBudget))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!Number.isNaN(n) && n > 0) {
              this.plugin.settings.packerTokenBudget = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Strip frontmatter")
      .setDesc("Drop YAML blocks from packed notes. Saves a lot of tokens.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.packerStripFrontmatter)
          .onChange(async (v) => {
            this.plugin.settings.packerStripFrontmatter = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Never pack these folders")
      .setDesc("Comma separated. Applies to the packer, the chat panel and MCP reads.")
      .addTextArea((t) => {
        t.inputEl.rows = 2;
        t.inputEl.style.width = "100%";
        t.setValue(this.plugin.settings.packerExcludeFolders.join(", ")).onChange(
          async (v) => {
            this.plugin.settings.packerExcludeFolders = v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          },
        );
      });

    /* ------------------------------------------------------------------- mcp */
    new Setting(containerEl).setName("Claude Desktop bridge (MCP)").setHeading();

    containerEl.createEl("p", {
      text:
        "Serves the memory tools over MCP on localhost so Claude Desktop can use them. " +
        "Claude Code does not need this — it reads the vault directly.",
      cls: "setting-item-description",
    });

    new Setting(containerEl)
      .setName("Enable local MCP server")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.mcpEnabled).onChange(async (v) => {
          this.plugin.settings.mcpEnabled = v;
          if (v && !this.plugin.settings.mcpToken) {
            this.plugin.settings.mcpToken = randomToken();
          }
          await this.plugin.saveSettings();
          await this.plugin.restartMcp();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Port")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.mcpPort)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n > 1024 && n < 65536) {
            this.plugin.settings.mcpPort = n;
            await this.plugin.saveSettings();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Allow writes over MCP")
      .setDesc("If off, Claude Desktop can search and read but not create or edit notes.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.mcpAllowWrites).onChange(async (v) => {
          this.plugin.settings.mcpAllowWrites = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Auth token")
      .setDesc("Required by the bridge. Regenerating invalidates existing config.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(this.plugin.settings.mcpToken).setDisabled(true);
      })
      .addButton((b) =>
        b.setButtonText("Regenerate").onClick(async () => {
          this.plugin.settings.mcpToken = randomToken();
          await this.plugin.saveSettings();
          await this.plugin.restartMcp();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Claude Desktop config")
      .setDesc("Copies the JSON block to paste into claude_desktop_config.json.")
      .addButton((b) =>
        b.setCta().setButtonText("Copy config").onClick(async () => {
          await navigator.clipboard.writeText(await this.plugin.mcpConfigSnippet());
          new Notice("Claude Desktop config copied to clipboard");
        }),
      );
  }
}
