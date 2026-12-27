# Local Smart Lookup

Local Smart Lookup is a small Obsidian plugin prototype for question-first semantic search over a vault.

It is inspired by Smart Lookup's useful boundary:

- Ask a plain-language question.
- Retrieve candidates by meaning, not exact text.
- Preview the best matches before trusting them.

This implementation is intentionally local-first:

- Embeddings are requested from a local oMLX/OpenAI-compatible model server.
- Vectors and metadata are stored locally with embedded LanceDB in the vault plugin folder.
- Optional reranking can call a local rerank endpoint.
- Dataview can narrow the searchable path set before semantic ranking.
- If the Obsidian Local REST API plugin or newer REST API plugin is installed, this plugin registers extension routes.

## Optional OpenRouter primary and local standby

Existing installations keep local search by default. To enable the second index on desktop:

1. In Local Smart Lookup settings, enter the key in **OpenRouter secret** (Obsidian secret `local-search-openrouter`), or launch Obsidian with `OPENROUTER_API_KEY` in its environment. A GUI launch may not inherit shell variables.
2. Set the HTTP proxy if needed, for example `http://127.0.0.1:28080`. Leave it blank for direct HTTPS.
3. Enable **Use OpenRouter with oMLX standby** and reload Obsidian. This starts paid embedding of all indexed Markdown chunks. Searches send query text and reranking candidates to OpenRouter.

The existing `lancedb`, metadata and queue stay local. The new files use the prefix `openrouter-`. The plugin uses `qwen/qwen3-embedding-4b` and `qwen/qwen3-reranker-0.6b`. Local search stays active during the first build. Reloading an interrupted build checks all notes again and skips unchanged chunks.

After the first build, edits wait in the local queue until **Synchronize oMLX standby** or a search failure. Deleted paths are removed immediately. The standby can temporarily return older content. A failed remote vector or rerank request retries the search locally and starts catch-up. After 60 seconds the next search tries OpenRouter again. Disable the toggle and reload for local-only use. Re-enabling reconciles the cloud index.

UI and `/local-smart-lookup/search/` share routing. Inspect `providers` on `/local-smart-lookup/status/` for active search, bootstrap readiness, retry time (Unix milliseconds) and both queues. Original status fields and raw `/si/` operations stay local to preserve vector compatibility. SI embedding calls can wake oMLX. **Index vault** targets the configured primary. Compact and wipe commands affect the local store.

## Expected local model server

By default the plugin calls:

- `POST http://127.0.0.1:11434/v1/embeddings`
- model: `nomic-embed-text`

The request follows OpenAI-compatible embedding shape:

```json
{
  "model": "nomic-embed-text",
  "input": ["text to embed"]
}
```

For reranking, configure a local endpoint that accepts:

```json
{
  "model": "your-reranker",
  "query": "question",
  "documents": ["candidate text"]
}
```

and returns either `results: [{ index, relevance_score }]` or an array of scored results.

Each search sends up to `rerankPoolSize` (default 50) candidate chunks in one
rerank request. Causal-LM rerankers such as Qwen3-Reranker on oMLX run one
forward pass per document and materialize full-vocabulary logits for every
token. Their memory therefore scales with pool size × chunk length. MLX keeps
those freed buffers cached, so a burst of searches (for example a benchmark
run) can ratchet server memory up. To bound it, lower `rerankPoolSize`, or set
`rerankMaxChars` (0 = whole chunk) to truncate only the text sent to the
reranker. Searches can pass `rerankPoolSize` / `rerankMaxChars` per request,
but those can only lower the settings, never raise them.

## Using a hosted provider

The embedding and rerank base URLs can point at a hosted API instead of a
server on this machine. Set an API key for each server in plugin settings.
The rerank key is optional: when it is empty, rerank requests reuse the
embedding API key. The same fallback applies to the rerank API key header.

Leave the API key header empty to send `Authorization: Bearer <key>`. Set it
to a header name such as `x-api-key` to send the raw key in that header
instead. An empty API key sends no auth header, so a local server that does
not check keys keeps working. A rejected key (HTTP 401 or 403) is reported as
"The embedding server rejected the API key" or "The rerank server rejected
the API key" and that leg is skipped like any other server failure.

The key is saved in the plugin's local `data.json`. Plugin REST routes,
including `/si/index_info/`, do not return it.

A hosted provider receives the text the plugin embeds and reranks: note
chunks during indexing, and the query plus candidate chunks during search.
That text leaves the machine.

Request and response bodies stay the OpenAI-style shapes above. The API key
only adds a header.

## Index storage

The local index lives at:

```text
<vault>/.obsidian/plugins/local-smart-lookup/lancedb/
```

Each chunk row stores:

- embedding vector
- note path, folder, basename, mtime, and size
- full content hash, body hash, frontmatter hash, chunking config hash
- embedding model and embedding dimension
- frontmatter JSON plus common scalar fields: `title`, `status`, `project`, `type`,
  `uuid`, `workspace`, `date_bucket`, `signal_kind`, `workflow_id`, `schema_ver`
- frontmatter tags and inline tags

**Id vs uuid:** chunk primary key is `id` (`path#bodyHash#position`). Note/session
id is `uuid`, projected from `frontmatter.uuid` or `frontmatter.session_uuid`.
Absent scalars are empty string `""` (never null).

**date_bucket:** `YYYY-MM-DD` from `frontmatter.date` (string-sliced, TZ-safe), else
from a `Daily/YYYY-MM-DD` path prefix, else `""`.

**schema_ver:** currently `3`. Bump when projected columns or their semantics change;
on load, a mismatch drops and recreates the LanceDB table (then the plugin queues a
full reindex). Regime stamp also lives in `index-meta.json` beside the DB
(`schema_ver`, `metric`, `built_at`, `embedding_model`, `embedding_dim`).

This lets the plugin make predictable reindex decisions:

- unchanged content is skipped
- frontmatter-only edits update metadata without re-embedding
- body, chunking, or embedding-model changes re-embed
- rename/move events update path metadata first, then verify whether content also changed

## Index queue

Indexing work is persisted at:

```text
<vault>/.obsidian/plugins/local-smart-lookup/index-queue.json
```

The queue is deduplicated by note path. If the same note changes several times while sync or editing is still active, only the latest queued version is processed. The queue is processed sequentially and resumes automatically after Obsidian restarts.

Full vault indexing now queues every markdown file instead of running one foreground batch. If the local embedding server is unavailable, the queue pauses on the failed file and retries after a delay.

## REST routes

When a REST API plugin with extension support is enabled, routes are registered under:

- `POST /local-smart-lookup/search/`
- `POST /local-smart-lookup/reindex/`
- `GET /local-smart-lookup/status/`
- `GET /frontmatter_keys/`
- `GET /frontmatter_keys/:name/`
- `POST /dataview/query/`
- `POST /graph/traverse/`
- `GET /si/health/`
- `GET /si/index_info/`
- `POST /si/embed_text/`
- `POST /si/query_metadata/`
- `POST /si/knn/`
- `POST /si/count_neighbors/`
- `POST /si/get_vectors/`
- `POST /si/filter/validate/`

### Frontmatter keys (Properties hygiene)

Read-only vault property inventory (not under `/si/*`). Uses Obsidian
`metadataCache` + Properties type manager when available so results match the
Properties pane even if the LanceDB index is stale or offline. Trailing slash;
Local REST bearer auth.

**Inventory** — `GET /frontmatter_keys/`

```json
[
  { "name": "workspace", "count": 1733, "type": "text" },
  { "name": "tags", "count": 2406, "type": "multitext" }
]
```

- `name`: YAML frontmatter / Obsidian Properties key
- `count`: note count (not chunk count)
- `type`: assigned Properties type when known, else inferred from a sample value
- Sort: descending `count`, then `name` ascending
- Empty vault / no properties → `[]`

**Files by key** — `GET /frontmatter_keys/:name/`

Returns `[{ "filename": "path/note.md" }, …]` for notes that set that property.
URL-decode `:name`. Unknown / unused key → `[]` (not 404).

Smoke (requires Local REST + `OBSIDIAN_API_KEY`):

```bash
./scripts/smoke_frontmatter_keys.sh
```

### Dataview DQL

Read-only Dataview `TABLE` / `LIST` / `TASK` results. `POST /dataview/query/`
uses the same Local REST bearer token. `CALENDAR`, DataviewJS, and inline
JavaScript are rejected. This is a result table, not the path filter on
`POST /local-smart-lookup/search/`.

```json
{
  "query": "TABLE status, owner FROM \"Projects\" WHERE status = \"active\"",
  "limit": 500
}
```

```json
{
  "type": "table",
  "headers": ["File", "status", "owner"],
  "rows": [{ "file": "Projects/example.md", "status": "active", "owner": "owner" }],
  "truncated": false,
  "index_ready": true
}
```

Full request, error, cap, and `index_ready` rules: [docs/dql-api.md](docs/dql-api.md).

```bash
./scripts/smoke_dql.sh
```

### Graph traverse

Read-only bounded walk over the in-memory link graph. `POST /graph/traverse/`
uses the same Local REST bearer token. `edges[].source` is a frontmatter field
or `$body` (wikilinks in the note body). `id_field` and `direction` are
optional: omit `id_field` to key nodes by vault path, and omit `direction`
for `out` (`in` and `both` are the other directions). Omit `start` to export
every note in `scope` plus the edges among them. Full schemas, caps, and
reserved `$body` / `$path` / `$mtime` names:
[docs/graph-api.md](docs/graph-api.md).

```json
{
  "scope": "Notes/",
  "id_field": "id",
  "edges": [{ "source": "depends_on" }, { "source": "$body", "sections": ["Definition of Done"] }],
  "start": ["alpha"],
  "direction": "in",
  "max_depth": null,
  "include": ["status", "$path"],
  "limit_nodes": 2000
}
```

```json
{
  "nodes": [{ "id": "beta", "path": "Notes/beta.md", "depth": 1, "fields": { "status": "ready", "$path": "Notes/beta.md" } }],
  "edges": [{ "from": "beta", "to": "alpha", "source": "depends_on" }],
  "unresolved": [],
  "conflicts": [],
  "cycles": [],
  "truncated": false,
  "index_ready": true
}
```

Nodes are ordered by depth, then id. Edges are ordered by from, to, then source.
`$body` edges also include `section`. `cycles` lists strongly connected components
of more than one node, computed over `cycle_sources` (default: every requested
edge source except `$body`). Each cycle includes that source list. A node cap,
edge cap, or deadline sets `truncated` and still returns 200. Unknown `direction`,
empty `edges`, unknown `start` values, or a `scope` with no notes returns 400.

```bash
./scripts/smoke_graph.sh
```

Semantic Index (`/si/*`) routes use trailing slashes and the Local REST bearer token.
They are **read-only**, **never rerank**, and use cosine **distance** thresholds
(`_distance <= T`). Full request/response schemas: [docs/si-api.md](docs/si-api.md).
Filter grammar and keyset pagination: [docs/si-filter-grammar.md](docs/si-filter-grammar.md).

Smoke all SI endpoints (requires Local REST + `OBSIDIAN_API_KEY`):

```bash
./scripts/smoke_si.sh
```

Search body:

```json
{
  "query": "local-first AI and user control strongest arguments",
  "limit": 10,
  "dataviewSource": "#research or \"Projects\"",
  "dataviewQuery": "LIST FROM #research WHERE status = \"active\"",
  "tags": ["research", "ai"],
  "frontmatter": {
    "status": "active",
    "project": "Local Search"
  },
  "where": "type = 'note'"
}
```

`tags`, `frontmatter`, and `where` are applied through LanceDB metadata filtering. Dataview remains optional for richer vault-specific filters.

**Dataview filters:** prefer `dataviewQuery` (full `LIST`/`TABLE`/`TASK`/`CALENDAR`).
`dataviewSource` is a backward-compatible alias: bare sources such as `#tag` or
`"Folder"` are wrapped as `LIST FROM …` and executed via Dataview `api.query`
(never `api.pages()`). Both fields share the same safe query path.

## Index maintenance

After upgrading to the paragraph-coverage fix (`markdown-body-v2`), run
**Local Smart Lookup: Index vault for Local Smart Lookup** once to repair existing
indexed notes. The changed chunking version forces unchanged notes to be
rechunked and re-embedded, restoring text omitted at paragraph boundaries.
Reload the plugin/app before starting the reindex; a reload alone does not
rebuild existing chunks. The persistent queue processes the vault in the
background, and progress is available at `/local-smart-lookup/status/`.

LanceDB is append-only: incremental note updates accumulate old versions and fragments.
The plugin runs an aggressive `optimize` (prune versions older than now) whenever the
index queue drains. For a bloated on-disk folder:

- **Compact index now** (command / settings) — in-place reclaim; search may slow while it runs.
  If free disk is too low for Lance `optimize` peak rewrite, compact exports live rows into a
  fresh table (no re-embedding) and swaps directories.
- **Wipe index and reindex** (settings, with confirm) — deletes `lancedb/` and re-embeds the vault (can take hours). Prefer Compact unless the index is corrupted.

Wipe is not exposed over REST.

## Development

```bash
npm install
npm run build
```

For development, symlink the whole repository into:

```text
<vault>/.obsidian/plugins/local-smart-lookup/
```

or copy `main.js`, `manifest.json`, `styles.css`, `package.json`, and `package-lock.json` there and run:

```bash
npm install --omit=dev
```

LanceDB is loaded from the plugin folder's local `node_modules`, so the runtime dependency must exist at:

```text
<vault>/.obsidian/plugins/local-smart-lookup/node_modules/@lancedb/lancedb/
```
