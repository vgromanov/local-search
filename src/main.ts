import { ProviderRouter, cloudSettings } from "./providers";
import { openRouterTransport } from "./openRouter";
import type { SearchOptions } from "./types";
import { Notice, Plugin, TFile } from "obsidian";
import { DataviewFilter } from "./dataview";
import { PersistentIndexQueue } from "./indexQueue";
import { VaultIndexer } from "./indexer";
import { LocalModelClient } from "./modelClient";
import { registerRestRoutes } from "./restRoutes";
import { SearchService } from "./searchService";
import { ConfirmModal, DEFAULT_SETTINGS, LocalSmartLookupSettingTab } from "./settings";
import { settingsFromStoredData } from "./storedSettings";
import type { LocalSmartLookupSettings } from "./types";
import { LanceVectorStore } from "./vectorStore";
import { LocalSmartLookupView, VIEW_TYPE_LOCAL_SMART_LOOKUP } from "./view";

export default class LocalSmartLookupPlugin extends Plugin {
  settings: LocalSmartLookupSettings;
  modelClient: LocalModelClient;
  vectorStore: LanceVectorStore;
  indexer: VaultIndexer;
  indexQueue: PersistentIndexQueue;
  searchService: SearchService;
  dataviewFilter: DataviewFilter;
  unregisterRestRoutes: (() => void) | null = null;

  private router = new ProviderRouter();
  private syncing = false;
  private cloud?: {
    bootstrap: () => Promise<void>;
    store: LanceVectorStore;
    queue: PersistentIndexQueue;
    search: SearchService;
  };

  providerStatus() {
    return {
      active: this.cloud && this.router.online ? "openrouter" : "local",
      ready: this.router.ready,
      retryAt: this.router.retryAt,
      openRouterQueue: this.cloud?.queue.status(),
      localQueue: this.indexQueue.status()
    };
  }

  private syncPending() {
    if (!this.indexQueue.status().queued) return;
    this.syncing = true;
    this.indexQueue.schedule(0);
  }

  async wipeLocal() {
    this.syncing = true;
    try {
      await this.indexQueue.wipeAndReindex();
    } catch (error) {
      this.syncing = false;
      throw error;
    }
  }

  async syncLocal() {
    this.syncing = true;
    try {
      await this.indexQueue.enqueueVault();
    } catch (error) {
      this.syncing = false;
      throw error;
    }
  }

  async indexPrimary() {
    return this.cloud ? this.cloud.queue.enqueueVault() : this.syncLocal();
  }

  async search(query: string, options: SearchOptions) {
    const local = () => this.searchService.search(query, options);
    const cloud = this.cloud;
    if (!cloud) return local();
    return this.router.run(() => cloud.search.search(query, options), local, () => this.syncPending());
  }

  private async loadCloud() {
    const getSettings = () => cloudSettings(this.settings,
      this.app.secretStorage?.getSecret("local-search-openrouter") || process.env.OPENROUTER_API_KEY || "");
    if (!getSettings().embeddingApiKey) throw new Error("Missing OpenRouter key");
    const client = new LocalModelClient(getSettings, openRouterTransport(this.settings.openRouterProxy ?? ""));
    const store = new LanceVectorStore(this, this.app.vault.adapter, "openrouter");
    try {
      await store.load();
      const indexer = new VaultIndexer(this.app, store, client, getSettings);
      let initialized = false;
      const queue = new PersistentIndexQueue(this.app, this, this.app.vault.adapter, indexer, store,
        "openrouter", () => initialized, () => {
          if (this.router.ready) return;
          store.endBootstrap();
          this.router.ready = true;
          this.settings.openRouterBuilt = !!this.settings.openRouterEnabled;
          void this.saveSettings();
        });
      await queue.load();
      this.router.ready = !!this.settings.openRouterBuilt && !store.consumedSchemaReset() && await store.count() > 0;
      if (!this.router.ready && this.settings.openRouterBuilt) {
        this.settings.openRouterBuilt = false;
        await this.saveSettings();
      }
      initialized = this.router.ready;
      const bootstrap = async () => {
        await store.beginBootstrap();
        await queue.enqueueVault();
        initialized = true;
        queue.schedule(0);
      };
      this.cloud = { store, queue, bootstrap, search: new SearchService(this.app, store, client, this.dataviewFilter, getSettings) };
    } catch (error) {
      store.close();
      throw error;
    }
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    this.modelClient = new LocalModelClient(() => this.settings);
    this.vectorStore = new LanceVectorStore(this, this.app.vault.adapter);
    await this.vectorStore.load();
    this.dataviewFilter = new DataviewFilter(this.app);
    this.indexer = new VaultIndexer(this.app, this.vectorStore, this.modelClient, () => this.settings);
    this.indexQueue = new PersistentIndexQueue(this.app, this, this.app.vault.adapter, this.indexer, this.vectorStore,
      "local", () => !this.cloud || this.syncing || !this.router.online,
      () => { this.syncing = false; });
    await this.indexQueue.load();
    this.searchService = new SearchService(this.app, this.vectorStore, this.modelClient, this.dataviewFilter, () => this.settings);

    if (this.settings.openRouterEnabled) {
      try {
        await this.loadCloud();
      } catch {
        this.settings.openRouterBuilt = false;
        await this.saveSettings();
        new Notice("OpenRouter setup failed. Check the key and proxy. Using local search.");
      }
    }

    this.addCommand({
      id: "sync-local-standby",
      name: "Synchronize oMLX standby",
      callback: () => void this.syncLocal()
    });

    if (this.vectorStore.consumedSchemaReset()) {
      this.syncing = true;
      new Notice("Local Smart Lookup: index schema upgraded — reindexing vault.");
      await this.indexQueue.enqueueVault();
    }

    this.registerView(
      VIEW_TYPE_LOCAL_SMART_LOOKUP,
      (leaf) => new LocalSmartLookupView(leaf, this)
    );

    this.addRibbonIcon("search", "Open Local Smart Lookup", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-local-smart-lookup",
      name: "Open Local Smart Lookup",
      callback: () => void this.activateView()
    });

    this.addCommand({
      id: "index-local-smart-lookup",
      name: "Index vault for Local Smart Lookup",
      callback: () => void this.indexPrimary()
    });

    this.addCommand({
      id: "rebuild-lexical-index-local-smart-lookup",
      name: "Rebuild lexical (BM25) index",
      callback: () => {
        new Notice("Local Smart Lookup: rebuilding lexical index...");
        void this.vectorStore.ensureLexicalIndex(true).then((ok) => {
          new Notice(ok
            ? "Local Smart Lookup: lexical index ready."
            : "Local Smart Lookup: lexical index build failed (see console).");
        });
      }
    });

    this.addCommand({
      id: "compact-index-local-smart-lookup",
      name: "Compact LanceDB index",
      callback: () => {
        void this.indexQueue.compactNow().catch((error) => {
          new Notice(`Compact failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    });

    this.addCommand({
      id: "wipe-index-local-smart-lookup",
      name: "Wipe index and reindex (destructive)",
      callback: () => {
        new ConfirmModal(
          this.app,
          "Wipe Local Smart Lookup index?",
          "This permanently deletes the on-disk LanceDB index and starts a full vault reindex. Re-embedding can take hours. Prefer Compact unless the index is corrupted.",
          "Wipe & reindex",
          () => this.wipeLocal().catch((error) => {
            new Notice(`Wipe failed: ${error instanceof Error ? error.message : String(error)}`);
          })
        ).open();
      }
    });

    // Obsidian fires vault `create` for every existing file while it loads the
    // vault. Listening before layout-ready enqueued the whole vault on each start
    // (and OOM'd the renderer), so attach vault listeners only once it's ready.
    this.app.workspace.onLayoutReady(() => {
      this.registerVaultEvents();
      this.indexQueue.schedule(2_000);
      if (this.cloud) {
        if (this.router.ready) this.cloud.queue.schedule(2_000);
        else void this.cloud.bootstrap().catch(() => new Notice("OpenRouter bootstrap failed. Reload to retry."));
      }
    });

    this.addSettingTab(new LocalSmartLookupSettingTab(this.app, this));
    this.tryRegisterRestRoutes();
    this.registerEvent(this.app.workspace.on("obsidian-local-rest-api:loaded" as never, () => {
      this.tryRegisterRestRoutes();
    }));
    new Notice("Local Smart Lookup loaded.");
  }

  onunload(): void {
    this.unregisterRestRoutes?.();
    this.unregisterRestRoutes = null;
    this.cloud?.queue.stop();
    this.cloud?.store.close();
    this.indexQueue?.stop();
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_LOCAL_SMART_LOOKUP);
    this.vectorStore?.close();
  }

  private registerVaultEvents(): void {
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file instanceof TFile && file.extension === "md") {
        void this.indexQueue.enqueuePath(file.path);
        void this.cloud?.queue.enqueuePath(file.path);
      }
    }));

    this.registerEvent(this.app.vault.on("create", (file) => {
      if (file instanceof TFile && file.extension === "md") {
        void this.indexQueue.enqueuePath(file.path);
        void this.cloud?.queue.enqueuePath(file.path);
      }
    }));

    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (file instanceof TFile && file.extension === "md") {
        for (const queue of [this.indexQueue, this.cloud?.queue]) {
          void queue?.enqueuePath(oldPath);
          void queue?.enqueuePath(file.path);
        }
        void this.vectorStore.deletePath(oldPath);
        void this.cloud?.store.deletePath(oldPath);
      }
    }));

    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (file instanceof TFile && file.extension === "md") {
        void this.vectorStore.deletePath(file.path);
        void this.cloud?.store.deletePath(file.path);
        void this.indexQueue.enqueuePath(file.path);
        void this.cloud?.queue.enqueuePath(file.path);
      }
    }));
  }

  tryRegisterRestRoutes(): void {
    if (this.unregisterRestRoutes) return;
    this.unregisterRestRoutes = registerRestRoutes(this);
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_LOCAL_SMART_LOOKUP)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE_LOCAL_SMART_LOOKUP, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async loadSettings(): Promise<void> {
    this.settings = settingsFromStoredData(DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
