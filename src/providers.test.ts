import assert from "node:assert/strict";
import { it } from "node:test";
import { ProviderRouter, cloudSettings } from "./providers.ts";
import { openRouterTransport } from "./openRouter.ts";

const success = { results: [], degraded: [] };
const unexpected = () => { throw Error("unexpected provider"); };

it("keeps local routing until bootstrap completes and never wakes standby on success", async () => {
  const router = new ProviderRouter();
  assert.equal(await router.run(unexpected, async () => success, unexpected), success);
  router.ready = true;
  let called = false;
  assert.equal(await router.run(async () => { called = true; return success; }, unexpected, unexpected), success);
  assert.ok(called);
});

for (const leg of ["vector", "rerank", "both"]) {
  it("falls back after " + leg + " failure, cools down and recovers", async () => {
    const router = new ProviderRouter();
    router.ready = true;
    let syncs = 0, attempts = 0;
    const remote = async () => {
      attempts++;
      if (leg === "both") throw Error("offline");
      return { results: [], degraded: [leg] };
    };
    for (let i = 0; i < 2; i++) {
      assert.equal(await router.run(remote, async () => success, () => syncs++), success);
    }
    assert.equal(syncs, 2);
    assert.equal(attempts, 1);
    router.retryAt = Date.now() - 1;
    assert.equal(await router.run(async () => success, unexpected, unexpected), success);
    assert.equal(router.retryAt, 0);
  });
}

it("preserves a partial primary result if standby also fails", async () => {
  const router = new ProviderRouter();
  router.ready = true;
  const partial = { results: [{}], degraded: ["rerank"] };
  assert.equal(await router.run(async () => partial, unexpected, () => {}), partial);
});

it("isolates server settings and credentials", () => {
  const settings = { embeddingApiKey: "local", rerankApiKey: "other", embeddingPath: "/custom" };
  const profile = cloudSettings(settings, "remote");
  assert.equal(profile.embeddingApiKey, "remote");
  assert.equal(profile.rerankApiKey, "");
  assert.equal(profile.embeddingPath, "/v1/embeddings");
  assert.equal(settings.embeddingApiKey, "local");
});

it("rejects missing auth and foreign hosts before sending", async () => {
  const send = openRouterTransport("");
  await assert.rejects(send({}), /Missing/);
  await assert.rejects(send({ headers: { Authorization: "test" }, url: "https://example.com" }), /host/);
});
