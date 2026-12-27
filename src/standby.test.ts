import { it } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";

// Exercise the real queue and store paths without an Obsidian renderer.
class TFile { extension = "md"; path = "note.md"; }
const source = buildSync({
  stdin: { contents: 'export * from "./src/indexer"; export * from "./src/indexQueue"; export * from "./src/vectorStore"', resolveDir: process.cwd() },
  platform: "node", format: "cjs", bundle: true, write: false, external: ["obsidian"]
}).outputFiles[0].text;
const bundle = { exports: {} };
const timers = { setTimeout: () => 1, clearTimeout() {} };
new Function("module", "require", "window", source)(bundle, name => {
  if (name === "obsidian") return { TFile, normalizePath: path => path, Notice: class {} };
  return process.getBuiltinModule(name);
}, timers);
const { PersistentIndexQueue, LanceVectorStore } = bundle.exports;

it("isolates databases, metadata and persistent queue files through restart and retry", async () => {
  const disk = new Map();
  const adapter = {
    exists: async path => disk.has(path),
    read: async path => disk.get(path),
    write: async (path, value) => disk.set(path, value)
  };
  const plugin = { manifest: { dir: "plugin" } };
  const file = new TFile();
  const app = { vault: { getAbstractFileByPath: () => file } };
  const local = new LanceVectorStore(plugin, adapter);
  const cloud = new LanceVectorStore(plugin, adapter, "openrouter");
  assert.equal(local.dbPath, "plugin/lancedb");
  assert.notEqual(local.dbPath, cloud.dbPath);
  assert.notEqual(local.metaPath, cloud.metaPath);
  let awake = false, calls = 0, drains = 0;
  const indexer = { indexFile: async () => {
    calls++;
    if (calls === 1) throw Error("offline");
    if (calls === 2) await resumed.enqueuePath(file.path);
    return "unchanged";
  } };
  const standby = () => new PersistentIndexQueue(app, plugin, adapter, indexer, local,
    "local", () => awake, () => drains++);
  const first = standby();
  await first.enqueuePath(file.path);
  const online = new PersistentIndexQueue(app, plugin, adapter, indexer, cloud, "openrouter");
  await online.enqueuePath("other.md");
  await first.process();
  assert.equal(calls, 0);
  first.stop();
  const resumed = standby();
  await resumed.load();
  assert.equal(resumed.status().queued, 1);
  awake = true;
  await resumed.process();
  assert.equal(resumed.status().failed, 1);
  assert.equal(JSON.parse(disk.get("plugin/index-queue.json")).items[0].path, file.path);
  await resumed.process();
  assert.equal(calls, 3);
  assert.equal(drains, 1);
  assert.equal(resumed.status().queued, 0);
  assert.equal(JSON.parse(disk.get("plugin/openrouter-index-queue.json")).items[0].path, "other.md");
});

import { mkdtemp, mkdir, rm, access } from "node:fs/promises";
import { join } from "node:path";

it("creates real independent LanceDB tables without duplicating the first note", async () => {
  const root = await mkdtemp(join(process.cwd(), ".standby-test-"));
  const adapter = {
    getBasePath: () => root,
    exists: path => access(join(root, path)).then(() => true, () => false),
    mkdir: path => mkdir(join(root, path), { recursive: true })
  };
  const plugin = { manifest: { dir: "plugin" } };
  const stores = ["local", "openrouter"].map(name => new LanceVectorStore(plugin, adapter, name));
  try {
    for (const [i, store] of stores.entries()) {
      await store.load();
      const file = Object.assign(new TFile(), { basename: "note", stat: { size: 5, mtime: 10 } });
      const app = { vault: { cachedRead: async () => "hello" }, metadataCache: { getFileCache: () => ({}) } };
      const indexer = new bundle.exports.VaultIndexer(app, store, {
        embed: async () => [i ? [1, 0] : [0, 1]]
      }, () => ({ embeddingModel: "model-" + i, chunkSize: 100, chunkOverlap: 10 }));
      assert.equal(await indexer.indexFile(file), "missing");
      assert.equal(await store.count(), 1);
      assert.equal(await indexer.indexFile(file), "unchanged");
    }
    assert.equal((await stores[0].sampleIndexedEmbedding()).embeddingModel, "model-0");
    assert.equal((await stores[1].sampleIndexedEmbedding()).embeddingModel, "model-1");
    await stores[1].deletePath("note.md");
    assert.equal(await stores[0].count(), 1);
    assert.equal(await stores[1].count(), 0);
  } finally {
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("batches new cloud notes, preserves vector order and retries without duplicate rows", async () => {
  const root = await mkdtemp(join(process.cwd(), ".standby-test-"));
  const adapter = {
    getBasePath: () => root,
    exists: path => access(join(root, path)).then(() => true, () => false),
    mkdir: path => mkdir(join(root, path), { recursive: true }),
    write: async () => {}
  };
  const plugin = { manifest: { dir: "plugin" } };
  const store = new LanceVectorStore(plugin, adapter, "openrouter");
  const files = ["a.md", "b's.md", "c.md"].map((path, i) =>
    Object.assign(new TFile(), { path, basename: String(i), stat: { size: 20, mtime: 10 } }));
  const app = { vault: {
    getAbstractFileByPath: path => files.find(f => f.path === path),
    cachedRead: async file => "note " + file.basename
  }, metadataCache: { getFileCache: () => ({}) } };
  const calls = [];
  const indexer = new bundle.exports.VaultIndexer(app, store, {
    embed: async texts => {
      calls.push(texts);
      return texts.map((_, i) => [i + 1, 1]);
    }
  }, () => ({ embeddingModel: "test", chunkSize: 100, chunkOverlap: 10 }));
  const queue = new PersistentIndexQueue(app, plugin, adapter, indexer, store, "openrouter");
  try {
    await store.load();
    await store.beginBootstrap();
    for (const file of files) await queue.enqueuePath(file.path);
    assert.equal(await queue.processNewNotes(), true);
    assert.deepEqual(calls, [["note 0", "note 1", "note 2"]]);
    assert.equal(queue.status().queued, 0);
    assert.equal(await store.count(), 3);
    const rows = await store.table.query().select(["path", "vector"]).toArray();
    for (const row of rows) assert.equal(row.vector.get(0), files.findIndex(f => f.path === row.path) + 1);
    assert.equal((await store.paths()).size, 3);
    store.endBootstrap();
    await store.beginBootstrap();
    assert.equal((await store.paths()).size, 3);
    await queue.enqueuePath(files[1].path);
    assert.equal(await queue.processNewNotes(), false);
    assert.equal(await indexer.indexFile(files[1]), "unchanged");
    assert.equal(calls.length, 1);
    assert.equal(await store.count(), 3);
    await store.deletePath(files[1].path);
    assert.equal(await store.hasAnyPath([files[1].path]), false);
    store.endBootstrap();
    assert.equal(await store.count(), 2);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
