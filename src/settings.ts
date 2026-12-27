import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import {
  DEFAULT_DATAVIEW_QUERY_MAX_ROWS,
  DEFAULT_DATAVIEW_QUERY_MAX_TIMEOUT_MS
} from "./dataviewQuery";
import type LocalSmartLookupPlugin from "./main";
import type { LocalSmartLookupSettings } from "./types";
import { formatBytes } from "./vectorStore";

export const DEFAULT_SETTINGS: LocalSmartLookupSettings = {
  embeddingBaseUrl: "http://127.0.0.1:11434",
  embeddingModel: "nomic-embed-text",
  embeddingPath: "/v1/embeddings",
  embeddingApiKey: "",
  embeddingApiKeyHeader: "",
  rerankBaseUrl: "http://127.0.0.1:11434",
  rerankModel: "",
  rerankPath: "/v1/rerank",
  rerankApiKey: "",
  rerankApiKeyHeader: "",
  useRerank: false,
  chunkSize: 1200,
  chunkOverlap: 180,
  defaultLimit: 10,
  defaultDataviewSource: "",
  dataviewQueryMaxRows: DEFAULT_DATAVIEW_QUERY_MAX_ROWS,
  dataviewQueryMaxTimeoutMs: DEFAULT_DATAVIEW_QUERY_MAX_TIMEOUT_MS,
  useLexical: true,
  candidateMultiplier: 4,
  rerankPoolSize: 50,
  rrfK: 60,
  rrfWeightRerank: 1,
  rrfWeightVector: 0.6,
  rrfWeightLexical: 0.4,
  rerankMaxChars: 0,
  queryInstruction: "Instruct: Given a question, retrieve vault notes that answer it\nQuery: ",
  collapseByNote: true
};

function numberSetting(value: string, fallback: number, min: number): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? Math.max(min, parsed) : fallback;
}

function addSecretText(
  setting: Setting,
  value: string,
  onChange: (value: string) => Promise<void>
): void {
  setting.addText((text) => {
    text.inputEl.type = "password";
    text.inputEl.autocomplete = "off";
    text.inputEl.spellcheck = false;
    text.setValue(value).onChange(onChange);
  });
}

export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private heading: string,
    private body: string,
    private confirmLabel: string,
    private onConfirm: () => void | Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.heading);
    this.contentEl.createEl("p", { text: this.body });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button
        .setButtonText(this.confirmLabel)
        .setWarning()
        .onClick(() => {
          this.close();
          void this.onConfirm();
        }));
  }
}

export class LocalSmartLookupSettingTab extends PluginSettingTab {
  plugin: LocalSmartLookupPlugin;

  constructor(app: App, plugin: LocalSmartLookupPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName("OpenRouter primary").setHeading();
    new Setting(containerEl)
      .setName("Use OpenRouter with oMLX standby")
      .setDesc("Reload after changing providers or proxy. Enabling starts a paid vault index and sends note text to OpenRouter. Local search stays available during the build.")
      .addToggle(toggle => toggle.setValue(!!this.plugin.settings.openRouterEnabled).onChange(async enabled => {
        this.plugin.settings.openRouterEnabled = enabled;
        this.plugin.settings.openRouterBuilt = false;
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl).setName("OpenRouter secret")
      .setDesc("Uses the Obsidian secret local-search-openrouter or OPENROUTER_API_KEY from the app environment.")
      .addText(field => {
        field.inputEl.type = "password";
        field.setPlaceholder("Replace key");
        field.inputEl.addEventListener("change", () => {
          const key = field.getValue().trim();
          if (key && this.app.secretStorage) this.app.secretStorage.setSecret("local-search-openrouter", key);
          else if (key) new Notice("This Obsidian version requires OPENROUTER_API_KEY in the app environment.");
          field.setValue("");
        });
      });
    new Setting(containerEl).setName("HTTP proxy for OpenRouter")
      .setDesc("Leave blank for direct connections. Reload after changing.")
      .addText(field => field.setPlaceholder("http://127.0.0.1:28080")
        .setValue(this.plugin.settings.openRouterProxy ?? "")
        .onChange(async value => {
          this.plugin.settings.openRouterProxy = value.trim();
          await this.plugin.saveSettings();
        }));
    const status = this.plugin.providerStatus();
    new Setting(containerEl).setName("Synchronize oMLX standby")
      .setDesc(`Active search: ${status.active}. Local pending: ${status.localQueue.queued}. OpenRouter pending: ${status.openRouterQueue?.queued ?? 0}.`)
      .addButton(button => button.setButtonText("Sync now").onClick(() => this.plugin.syncLocal()));
    new Setting(containerEl).setName("Local model servers").setHeading();

    new Setting(containerEl)
      .setName("Embedding server")
      .setDesc("OpenAI-compatible base URL, local or hosted. A hosted URL sends note text off this machine.")
      .addText((text) => text
        .setPlaceholder("http://127.0.0.1:11434")
        .setValue(this.plugin.settings.embeddingBaseUrl)
        .onChange(async (value) => {
          this.plugin.settings.embeddingBaseUrl = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Embedding path")
      .addText((text) => text
        .setPlaceholder("/v1/embeddings")
        .setValue(this.plugin.settings.embeddingPath)
        .onChange(async (value) => {
          this.plugin.settings.embeddingPath = value.trim() || DEFAULT_SETTINGS.embeddingPath;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Embedding model")
      .addText((text) => text
        .setPlaceholder("nomic-embed-text")
        .setValue(this.plugin.settings.embeddingModel)
        .onChange(async (value) => {
          this.plugin.settings.embeddingModel = value.trim();
          await this.plugin.saveSettings();
        }));

    addSecretText(
      new Setting(containerEl)
        .setName("Embedding API key")
        .setDesc("Leave empty to send no auth header. Stored in this plugin's data.json and omitted from REST responses."),
      this.plugin.settings.embeddingApiKey,
      async (value) => {
        this.plugin.settings.embeddingApiKey = value.trim();
        await this.plugin.saveSettings();
      }
    );

    new Setting(containerEl)
      .setName("Embedding API key header")
      .setDesc("Optional header name. Empty sends Authorization: Bearer. Set x-api-key to send the raw key in that header.")
      .addText((text) => text
        .setPlaceholder("Authorization")
        .setValue(this.plugin.settings.embeddingApiKeyHeader)
        .onChange(async (value) => {
          this.plugin.settings.embeddingApiKeyHeader = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Use reranker")
      .setDesc("Reranks the vector candidates through the rerank server after semantic retrieval.")
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.useRerank)
        .onChange(async (value) => {
          this.plugin.settings.useRerank = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Rerank server")
      .setDesc("OpenAI-compatible base URL. It may be a different host than the embedding server.")
      .addText((text) => text
        .setPlaceholder("http://127.0.0.1:11434")
        .setValue(this.plugin.settings.rerankBaseUrl)
        .onChange(async (value) => {
          this.plugin.settings.rerankBaseUrl = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Rerank path")
      .addText((text) => text
        .setPlaceholder("/v1/rerank")
        .setValue(this.plugin.settings.rerankPath)
        .onChange(async (value) => {
          this.plugin.settings.rerankPath = value.trim() || DEFAULT_SETTINGS.rerankPath;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Rerank model")
      .addText((text) => text
        .setPlaceholder("local-reranker")
        .setValue(this.plugin.settings.rerankModel)
        .onChange(async (value) => {
          this.plugin.settings.rerankModel = value.trim();
          await this.plugin.saveSettings();
        }));

    addSecretText(
      new Setting(containerEl)
        .setName("Rerank API key")
        .setDesc("Optional. Leave empty to reuse the embedding API key."),
      this.plugin.settings.rerankApiKey,
      async (value) => {
        this.plugin.settings.rerankApiKey = value.trim();
        await this.plugin.saveSettings();
      }
    );

    new Setting(containerEl)
      .setName("Rerank API key header")
      .setDesc("Optional. Leave empty to reuse the embedding API key header.")
      .addText((text) => text
        .setPlaceholder("Authorization")
        .setValue(this.plugin.settings.rerankApiKeyHeader)
        .onChange(async (value) => {
          this.plugin.settings.rerankApiKeyHeader = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Lexical (BM25) fusion")
      .setDesc("Add a full-text BM25 retrieval leg and fuse it with vector + rerank via Reciprocal Rank Fusion. Recovers exact-term matches and breaks reranker score ties.")
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.useLexical)
        .onChange(async (value) => {
          this.plugin.settings.useLexical = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("RRF k")
      .setDesc("Reciprocal Rank Fusion constant. Higher flattens the contribution of top ranks.")
      .addText((text) => text
        .setPlaceholder("60")
        .setValue(String(this.plugin.settings.rrfK))
        .onChange(async (value) => {
          this.plugin.settings.rrfK = numberSetting(value, DEFAULT_SETTINGS.rrfK, 1);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("RRF weights (rerank / vector / lexical)")
      .setDesc("Relative authority of each ranked leg in the fusion.")
      .addText((text) => text
        .setPlaceholder("1")
        .setValue(String(this.plugin.settings.rrfWeightRerank))
        .onChange(async (value) => {
          this.plugin.settings.rrfWeightRerank = numberSetting(value, DEFAULT_SETTINGS.rrfWeightRerank, 0);
          await this.plugin.saveSettings();
        }))
      .addText((text) => text
        .setPlaceholder("0.6")
        .setValue(String(this.plugin.settings.rrfWeightVector))
        .onChange(async (value) => {
          this.plugin.settings.rrfWeightVector = numberSetting(value, DEFAULT_SETTINGS.rrfWeightVector, 0);
          await this.plugin.saveSettings();
        }))
      .addText((text) => text
        .setPlaceholder("0.4")
        .setValue(String(this.plugin.settings.rrfWeightLexical))
        .onChange(async (value) => {
          this.plugin.settings.rrfWeightLexical = numberSetting(value, DEFAULT_SETTINGS.rrfWeightLexical, 0);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Candidate multiplier")
      .setDesc("Per-leg over-fetch factor before fusion (limit x multiplier).")
      .addText((text) => text
        .setPlaceholder("4")
        .setValue(String(this.plugin.settings.candidateMultiplier))
        .onChange(async (value) => {
          this.plugin.settings.candidateMultiplier = Math.round(numberSetting(value, DEFAULT_SETTINGS.candidateMultiplier, 1));
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Rerank pool size")
      .setDesc("Maximum merged candidates sent to the cross-encoder per search.")
      .addText((text) => text
        .setPlaceholder("50")
        .setValue(String(this.plugin.settings.rerankPoolSize))
        .onChange(async (value) => {
          this.plugin.settings.rerankPoolSize = Math.round(numberSetting(value, DEFAULT_SETTINGS.rerankPoolSize, 1));
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Rerank document length")
      .setDesc("Characters of each candidate chunk sent to the cross-encoder (0 = whole chunk). Lower values cut reranker memory and latency on causal-LM rerankers such as Qwen3-Reranker.")
      .addText((text) => text
        .setPlaceholder("0")
        .setValue(String(this.plugin.settings.rerankMaxChars))
        .onChange(async (value) => {
          this.plugin.settings.rerankMaxChars = Math.round(numberSetting(value, DEFAULT_SETTINGS.rerankMaxChars, 0));
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Query instruction")
      .setDesc("Prefix added to search queries (not documents) before embedding, for instruction-aware models such as Qwen3-Embedding. Leave empty for models like nomic-embed-text. Changing it needs no reindex.")
      .addTextArea((text) => text
        .setPlaceholder("Instruct: <task>\\nQuery: ")
        .setValue(this.plugin.settings.queryInstruction)
        .onChange(async (value) => {
          this.plugin.settings.queryInstruction = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("One result per note")
      .setDesc("Collapse chunk hits to the best chunk per note. Requests can override with collapse: false.")
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.collapseByNote)
        .onChange(async (value) => {
          this.plugin.settings.collapseByNote = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Dataview query row cap")
      .setDesc("Hard maximum rows for the Dataview query route. Larger requests are clamped to this value.")
      .addText((text) => text
        .setPlaceholder(String(DEFAULT_DATAVIEW_QUERY_MAX_ROWS))
        .setValue(String(this.plugin.settings.dataviewQueryMaxRows))
        .onChange(async (value) => {
          this.plugin.settings.dataviewQueryMaxRows = Math.round(
            numberSetting(value, DEFAULT_DATAVIEW_QUERY_MAX_ROWS, 1)
          );
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Dataview query timeout cap")
      .setDesc("Hard maximum timeout in milliseconds for the Dataview query route.")
      .addText((text) => text
        .setPlaceholder(String(DEFAULT_DATAVIEW_QUERY_MAX_TIMEOUT_MS))
        .setValue(String(this.plugin.settings.dataviewQueryMaxTimeoutMs))
        .onChange(async (value) => {
          this.plugin.settings.dataviewQueryMaxTimeoutMs = Math.round(
            numberSetting(value, DEFAULT_DATAVIEW_QUERY_MAX_TIMEOUT_MS, 1)
          );
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Default Dataview source")
      .setDesc("Optional Dataview source filter, for example #research or \"Projects\".")
      .addText((text) => text
        .setPlaceholder("#research or \"Projects\"")
        .setValue(this.plugin.settings.defaultDataviewSource)
        .onChange(async (value) => {
          this.plugin.settings.defaultDataviewSource = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Default result count")
      .addText((text) => text
        .setPlaceholder("10")
        .setValue(String(this.plugin.settings.defaultLimit))
        .onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          this.plugin.settings.defaultLimit = Number.isFinite(parsed) ? Math.max(1, parsed) : DEFAULT_SETTINGS.defaultLimit;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Chunk size")
      .setDesc("Approximate characters per indexed chunk.")
      .addText((text) => text
        .setPlaceholder("1200")
        .setValue(String(this.plugin.settings.chunkSize))
        .onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          this.plugin.settings.chunkSize = Number.isFinite(parsed) ? Math.max(300, parsed) : DEFAULT_SETTINGS.chunkSize;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Chunk overlap")
      .addText((text) => text
        .setPlaceholder("180")
        .setValue(String(this.plugin.settings.chunkOverlap))
        .onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          this.plugin.settings.chunkOverlap = Number.isFinite(parsed) ? Math.max(0, parsed) : DEFAULT_SETTINGS.chunkOverlap;
          await this.plugin.saveSettings();
        }));

    containerEl.createEl("h3", { text: "Index maintenance" });

    const sizeSetting = new Setting(containerEl)
      .setName("On-disk index size")
      .setDesc("Measuring…");
    void this.plugin.vectorStore.measureDbBytes().then((bytes) => {
      sizeSetting.setDesc(`LanceDB folder is currently ${formatBytes(bytes)}.`);
    }).catch(() => {
      sizeSetting.setDesc("Could not measure LanceDB folder size.");
    });

    new Setting(containerEl)
      .setName("Compact index now")
      .setDesc("In-place reclaim of old LanceDB versions and fragments. Search may slow while it runs. Queue must be idle.")
      .addButton((button) => button
        .setButtonText("Compact")
        .onClick(async () => {
          button.setDisabled(true);
          try {
            await this.plugin.indexQueue.compactNow();
            this.display();
          } catch (error) {
            new Notice(`Compact failed: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            button.setDisabled(false);
          }
        }));

    new Setting(containerEl)
      .setName("Wipe index and reindex")
      .setDesc("Deletes the local vector index and queues a full re-embed. On a large vault this can take hours; semantic search is limited until the queue catches up.")
      .addButton((button) => button
        .setButtonText("Wipe & reindex")
        .setWarning()
        .onClick(() => {
          new ConfirmModal(
            this.app,
            "Wipe Local Smart Lookup index?",
            "This permanently deletes the on-disk LanceDB index and starts a full vault reindex. Re-embedding can take hours. Prefer Compact unless the index is corrupted.",
            "Wipe & reindex",
            async () => {
              try {
                await this.plugin.wipeLocal();
                this.display();
              } catch (error) {
                new Notice(`Wipe failed: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          ).open();
        }));
  }
}
