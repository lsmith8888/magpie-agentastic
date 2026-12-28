// Smoke test without magpie: list models over ACP, then (needs login)
// send one prompt through the plugin's fetch handler.
//   node smoke.mjs           models only
//   node smoke.mjs prompt    models + one prompt
import { _internal } from "./index.mjs"

console.log("binary:", _internal.findAgentastic())
const models = await _internal.listModels()
const ids = Object.keys(models)
console.log(`models (${ids.length}):`, ids.slice(0, 12).join(", "), ids.length > 12 ? "…" : "")

if (process.argv[2] === "prompt") {
  const res = await _internal.handle("agentastic://local/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: process.argv[3] || "agentastic:code-free",
      max_tokens: 64,
      messages: [{ role: "user", content: "Reply with exactly: ACP_OK" }],
    }),
  })
  console.log("status:", res.status)
  console.log(await res.text())
}
