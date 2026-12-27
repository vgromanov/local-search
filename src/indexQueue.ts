import { Notice, TFile } from "obsidian";
import type { App, DataAdapter, Plugin } from "obsidian";
import { normalizePath } from "obsidian";
import type { CompactResult, IndexDecision, LanceVectorStore } from "./vectorStore";
import { formatBytes } from "./vectorStore";
import type { VaultIndexer } from "./indexer";
import { shouldOptimizeAfterDrain } from "./lanceOptimize";
import { createCoalescedSaver, parseStoredQueue } from "./queueStore";
import type { QueueItem, StoredQueue } from "./queueStore";

export type QueueStats = {
  queued: number;
  isProcessing: boolean;
  processingPath: string;
  processed: number;
  embedded: number;
  metadataOnly: number;
  unchanged: number;
  failed: number;
  lastError: string;
};

function emptyStats(): QueueStats {
  return {
    queued: 0,
    isProcessing: false,
    processingPath: "",
    processed: 0,
    embedded: 0,
    metadataOnly: 0,
    unchanged: 0,
    failed: 0,
    lastError: ""
  };
}

function countsAsEmbedded(decision: IndexDecision): boolean {
  return decision === "missing" || decision === "content-changed" || decision === "config-changed";
}

export class PersistentIndexQueue {
  private items = new Map<string, QueueItem>();
  private queuePath: string;
  private timer: number | null = null;
  private stopped = false;
  private stats: QueueStats = emptyStats();
  private maintenanceRunning = false;
  private pendingMutations = 0;
  private lastOptimizeAtMs = 0;
  private readonly save = createCoalescedSaver(() => this.writeQueue());

  constructor(
    private app: App,
    private plugin: Plugin,
    private adapter: DataAdapter,
    private indexer: VaultIndexer,
    private store: LanceVectorStore,
    private profile: "local" | "openrouter" = "local",
    private canRun: () => boolean = () => true,
    private onDrain?: () => void
  ) {
    const pluginDir = normalizePath(plugin.manifest.dir ?? ".obsidian/plugins/local-smart-lookup");
    this.queuePath = normalizePath(`${pluginDir}/${profile === "local" ? "" : "openrouter-"}index-queue.json`);
  }

  async load(): Promise<void> {
    if (!(await this.adapter.exists(this.queuePath))) return;
    const { items, corrupt } = parseStoredQueue(await this.adapter.read(this.queuePath));
    if (corrupt) {
      console.warn(`Local Smart Lookup: ${this.queuePath} is empty or unreadable; starting with an empty queue.`);
    }
    this.items = new Map(items.map((item) => [item.path, item]));
    this.updateQueuedCount();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
    }
    this.timer = null;
  }

  status(): QueueStats {
    this.updateQueuedCount();
    return { ...this.stats };
  }

  async enqueuePath(path: string, delayMs = 750): Promise<void> {
    this.setQueuedPath(path);
    await this.save();
    this.schedule(delayMs);
  }

  async enqueueVault(): Promise<void> {
    const files = this.app.vault.getMarkdownFiles();
    const existingPaths = new Set(files.map((file) => file.path));
    await this.store.removeMissingPaths(existingPaths);
    for (const file of files) {
      this.setQueuedPath(file.path);
    }
    await this.save();
    this.schedule(0);
    new Notice(`Local Smart Lookup queued ${files.length} markdown files.`);
  }

  /**
   * In-place LanceDB reclaim. Requires idle queue (no items / not processing).
   */
  async compactNow(): Promise<CompactResult> {
    this.assertIdleForMaintenance("compact");
    this.maintenanceRunning = true;
    try {
      new Notice("Local Smart Lookup: compacting index (search may slow)...");
      const result = await this.store.compactUntilStable(5);
      this.pendingMutations = 0;
      this.lastOptimizeAtMs = Date.now();
      await this.indexer.persistIndexMeta();
      new Notice(
        `Local Smart Lookup: compact done — ${formatBytes(result.beforeBytes)} → ${formatBytes(result.afterBytes)} (${result.passes} pass${result.passes === 1 ? "" : "es"}).`
      );
      return result;
    } finally {
      this.maintenanceRunning = false;
    }
  }

  /**
   * Wipe on-disk LanceDB and re-enqueue full vault reindex. Hours of downtime possible.
   */
  async wipeAndReindex(): Promise<void> {
    this.assertIdleForMaintenance("wipe");
    this.maintenanceRunning = true;
    try {
      if (this.timer !== null) {
        window.clearTimeout(this.timer);
        this.timer = null;
      }
      this.items.clear();
      this.pendingMutations = 0;
      this.lastOptimizeAtMs = 0;
      await this.save();
      new Notice("Local Smart Lookup: wiping index...");
      await this.store.wipeIndex();
      // Populate queue while maintenance blocks schedule(); arm timer in finally.
      const files = this.app.vault.getMarkdownFiles();
      for (const file of files) {
        this.setQueuedPath(file.path);
      }
      await this.save();
      new Notice(`Local Smart Lookup: wipe complete — queued ${files.length} files for reindex.`);
    } finally {
      this.maintenanceRunning = false;
      if (!this.stopped && this.items.size > 0) {
        this.schedule(0);
      }
    }
  }

  schedule(delayMs = 750): void {
    if (!this.canRun() || this.stopped || this.stats.isProcessing || this.maintenanceRunning) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.process();
    }, delayMs);
  }

  private assertIdleForMaintenance(action: string): void {
    if (this.maintenanceRunning) {
      throw new Error(`Another index maintenance task is already running.`);
    }
    if (this.stats.isProcessing || this.items.size > 0) {
      throw new Error(
        `Cannot ${action} while the index queue is busy (${this.items.size} queued). Wait until it drains.`
      );
    }
  }

  private async processNewNotes(): Promise<boolean> {
    const items: QueueItem[] = [];
    const files: TFile[] = [];
    let bytes = 0;
    for (const item of this.items.values()) {
      const file = this.app.vault.getAbstractFileByPath(item.path);
      if (item.attempts || !(file instanceof TFile) || file.extension !== "md") break;
      if (files.length && bytes + file.stat.size > 48_000) break;
      items.push(item);
      files.push(file);
      bytes += file.stat.size;
      if (files.length === 12) break;
    }
    if (!items.length || await this.store.hasAnyPath(items.map(item => item.path))) return false;
    await this.indexer.indexMissing(files);
    for (const item of items) {
      if (this.items.get(item.path) === item) this.items.delete(item.path);
    }
    this.stats.processed += items.length;
    this.stats.embedded += items.length;
    this.pendingMutations += items.length;
    this.stats.lastError = "";
    this.updateQueuedCount();
    if (this.stats.processed % 50 < items.length) await this.save();
    return true;
  }

  private async process(): Promise<void> {
    if (!this.canRun() || this.stopped || this.stats.isProcessing || this.maintenanceRunning) return;
    this.stats.isProcessing = true;

    try {
      while (this.canRun() && !this.stopped && this.items.size > 0) {
        const item = this.nextItem();
        if (!item) break;
        this.stats.processingPath = item.path;
        try {
          if (this.profile === "openrouter" && await this.processNewNotes()) continue;
          const file = this.app.vault.getAbstractFileByPath(item.path);
          const decision = file instanceof TFile && file.extension === "md"
            ? await this.indexer.indexFile(file)
            : await this.store.deletePath(item.path);
          // A newer edit may have arrived while inference was in flight.
          if (this.items.get(item.path) === item) this.items.delete(item.path);
          this.updateQueuedCount();
          if (this.stats.processed % 50 === 49) await this.save();
          this.stats.processed++;
          if (decision && countsAsEmbedded(decision)) {
            this.stats.embedded++;
            this.pendingMutations++;
          }
          if (decision === "metadata-only") {
            this.stats.metadataOnly++;
            this.pendingMutations++;
          }
          if (decision === "unchanged") this.stats.unchanged++;
          this.stats.lastError = "";
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.stats.failed++;
          this.stats.lastError = message;
          if (this.items.get(item.path) === item) this.items.set(item.path, {
            ...item,
            attempts: item.attempts + 1,
            lastError: message,
            updatedAt: new Date().toISOString()
          });
          await this.save();
          new Notice(`Local Smart Lookup queue paused: ${message}`);
          break;
        }
      }
    } finally {
      this.stats.processingPath = "";
      this.stats.isProcessing = false;
      this.updateQueuedCount();
      await this.save();
      if (!this.stopped && this.items.size > 0) {
        this.schedule(10_000);
      } else if (!this.stopped && !this.maintenanceRunning) {
        this.onDrain?.();
        if (shouldOptimizeAfterDrain({
          pendingMutations: this.pendingMutations,
          lastOptimizeAtMs: this.lastOptimizeAtMs,
          nowMs: Date.now()
        })) {
          // Queue drained with enough mutations or elapsed cooldown: fold new
          // fragments into vector + FTS indexes and prune old Lance versions.
          await this.store.optimize();
          this.pendingMutations = 0;
          this.lastOptimizeAtMs = Date.now();
          await this.store.ensureLexicalIndex();
          await this.indexer.persistIndexMeta();
        } else if (this.pendingMutations > 0) {
          await this.store.ensureLexicalIndex();
        }
      }
    }
  }

  private nextItem(): QueueItem | null {
    return this.items.values().next().value ?? null;
  }

  private setQueuedPath(path: string): void {
    const now = new Date().toISOString();
    const existing = this.items.get(path);
    this.items.set(path, {
      path,
      enqueuedAt: existing?.enqueuedAt ?? now,
      updatedAt: now,
      attempts: existing?.attempts ?? 0,
      lastError: existing?.lastError ?? ""
    });
  }

  private async writeQueue(): Promise<void> {
    this.updateQueuedCount();
    const stored: StoredQueue = {
      version: 1,
      items: Array.from(this.items.values()).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    };
    await this.adapter.write(this.queuePath, JSON.stringify(stored, null, 2));
  }

  private updateQueuedCount(): void {
    this.stats.queued = this.items.size;
  }
}
