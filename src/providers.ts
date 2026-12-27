import type { LocalSmartLookupSettings, SearchResponse } from "./types";

export function cloudSettings(local: LocalSmartLookupSettings, key: string): LocalSmartLookupSettings {
  return {
    ...local,
    embeddingBaseUrl: "https://openrouter.ai/api",
    embeddingPath: "/v1/embeddings",
    embeddingModel: "qwen/qwen3-embedding-4b",
    embeddingApiKey: key,
    embeddingApiKeyHeader: "",
    rerankBaseUrl: "https://openrouter.ai/api",
    rerankPath: "/v1/rerank",
    rerankModel: "qwen/qwen3-reranker-0.6b",
    rerankApiKey: "",
    rerankApiKeyHeader: ""
  };
}

export class ProviderRouter {
  ready = false;
  retryAt = 0;
  get online() { return this.ready && Date.now() >= this.retryAt; }

  async run(primary: () => Promise<SearchResponse>, local: () => Promise<SearchResponse>,
            sync: () => void): Promise<SearchResponse> {
    if (!this.ready) return local();
    let partial: SearchResponse | undefined;
    if (this.online) {
      try {
        partial = await primary();
        if (!partial.degraded.some(leg => leg === "vector" || leg === "rerank")) {
          this.retryAt = 0;
          return partial;
        }
      } catch {
        // Both retrieval legs may have failed.
      }
      this.retryAt = Date.now() + 60_000;
    }
    sync();
    try {
      const result = await local();
      return result.degraded.includes("vector") && partial?.results.length ? partial : result;
    } catch (error) {
      if (partial) return partial;
      throw error;
    }
  }
}
