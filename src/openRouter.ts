import { request } from "https";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ModelHttpRequest } from "./modelAuth";

export function openRouterTransport(proxy: string): ModelHttpRequest {
  const agent = proxy ? new HttpsProxyAgent(proxy, { keepAlive: true, maxFreeSockets: 2 }) : undefined;
  return async init => {
    if (!init.headers?.Authorization) throw new Error("Missing OpenRouter key");
    if (new URL(init.url).origin !== "https://openrouter.ai") throw new Error("Invalid OpenRouter host");
    return new Promise((resolve, reject) => {
      const req = request(init.url, {
        agent, method: init.method, headers: { ...init.headers, "Content-Type": init.contentType }
      }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 500, text: res.statusCode === 200 ? text : "" }));
      });
      const timer = setTimeout(() => {
        const error = new Error("OpenRouter timeout");
        req.destroy(error);
        reject(error);
      }, 30_000);
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end(init.body);
    });
  };
}
