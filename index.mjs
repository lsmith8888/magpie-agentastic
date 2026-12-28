// Agentastic as a magpie/OpenCode provider, through the local Agentastic
// CLI over ACP (`agentastic acp`). Prototype, modelled on
// magpie-community/plugins' ACP plugins (agy-cli, mistral-vibe):
//
//   config          declares the provider + fallback models
//   auth.methods    oauth "code" flow driving `agentastic login --no-browser`
//                   (the CLI keeps the credentials; the plugin stores only
//                   the marker key "agentastic-cli")
//   auth.loader     fetch() answering Anthropic Messages requests by running
//                   one ACP session/prompt turn per request
//   provider.models live model list from session/new's configOptions
//
// Prototype limits (deliberate): no session reuse (history is flattened
// into each prompt), no tool-call bridge (permission requests are
// rejected, mode is "ask", cwd is an empty temp dir), text only.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { AcpConnection, spawnAcp } from "./acp.mjs"

export const PROVIDER_ID = "agentastic"
const PROVIDER_NAME = "Agentastic"
const NPM_ANTHROPIC = "@ai-sdk/anthropic"
const BASE_URL = "agentastic://local"
const VERSION = "0.1.0"

// Fallback list before a live session/new has been read. Values are the
// ACP configOption values agentastic 0.28.1 offered on 2026-12-28.
const FALLBACK_MODELS = [
  { value: "agentastic:code-free", name: "Agentastic Code Free" },
  { value: "agentastic:particle", name: "Agentastic Particle" },
  { value: "agentastic:sonnet", name: "Agentastic Sonnet" },
  { value: "agentastic:opus", name: "Agentastic Opus" },
  { value: "agentastic:gpt", name: "Agentastic GPT" },
  { value: "agentastic:gemini", name: "Agentastic Gemini" },
  { value: "agentastic:glm", name: "Agentastic GLM" },
  { value: "agentastic:deepseek", name: "Agentastic DeepSeek" },
  { value: "auto", name: "Auto" },
]

function pluginDir() {
  return path.dirname(new URL(import.meta.url).pathname)
}

// findAgentastic locates the CLI: $AGENTASTIC_BIN, this folder's own
// .agentastic-home (the cloud test install), ~/.agentastic/bin, then PATH.
export function findAgentastic() {
  const candidates = [
    process.env.AGENTASTIC_BIN,
    path.join(pluginDir(), ".agentastic-home", "bin", "agentastic"),
    path.join(os.homedir(), ".agentastic", "bin", "agentastic"),
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK)
      return c
    } catch {}
  }
  return "agentastic" // PATH lookup; spawn failure surfaces as an error
}

function cliEnv() {
  const env = { ...process.env }
  // If the binary came from this folder's install, its home is beside it.
  const localHome = path.join(pluginDir(), ".agentastic-home")
  if (!env.AGENTASTIC_HOME && findAgentastic().startsWith(localHome)) {
    env.AGENTASTIC_HOME = localHome
  }
  return env
}

function jsonError(status, message, { headers } = {}) {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "api_error", message } }),
    { status, headers: { "Content-Type": "application/json", ...headers } },
  )
}

const REJECT = (p) => ({
  outcome: {
    outcome: "selected",
    optionId: (p.options || []).find((o) => o.kind === "reject_once")?.optionId ?? "reject_once",
  },
})

// openSession starts `agentastic acp`, initializes, and opens one session
// in an empty temp dir. onText receives agent_message_chunk text.
async function openSession({ onText } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agentastic-magpie-"))
  const child = spawnAcp(findAgentastic(), ["acp"], { cwd, env: cliEnv() })
  const conn = new AcpConnection(child, {
    onNotify: (method, params) => {
      if (method !== "session/update") return
      const u = params?.update
      if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        onText?.(u.content.text || "")
      }
    },
    onRequest: (method, params) => {
      if (method === "session/request_permission") return REJECT(params)
      return undefined
    },
  })
  const cleanup = () => {
    conn.kill()
    try { fs.rmSync(cwd, { recursive: true, force: true }) } catch {}
  }
  try {
    await conn.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "magpie-agentastic", version: VERSION },
    }, 30_000)
    const session = await conn.request("session/new", { cwd, mcpServers: [] }, 60_000)
    if (!session?.sessionId) throw new Error("agentastic acp returned no sessionId")
    return { conn, session, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

function modelOptions(session) {
  const opt = (session?.configOptions || []).find((o) => o.id === "model")
  return Array.isArray(opt?.options) ? opt.options : []
}

function modelEntry(m) {
  return {
    id: m.value,
    name: m.name || m.value,
    npm: NPM_ANTHROPIC,
    limit: { context: 200_000, output: 32_768 },
    api: { id: m.value, url: BASE_URL, npm: NPM_ANTHROPIC },
    capabilities: { attachment: false, input: { text: true, image: false }, output: { text: true } },
  }
}

let cachedModels = null
export async function listModels() {
  if (cachedModels) return cachedModels
  try {
    const { session, cleanup } = await openSession()
    try {
      const options = modelOptions(session)
      if (options.length) {
        cachedModels = Object.fromEntries(options.map((m) => [m.value, modelEntry(m)]))
        return cachedModels
      }
    } finally {
      cleanup()
    }
  } catch {}
  return Object.fromEntries(FALLBACK_MODELS.map((m) => [m.value, modelEntry(m)]))
}

// flattenPrompt turns an Anthropic Messages body into one ACP prompt.
// History is inlined (no session reuse in the prototype).
export function flattenPrompt(body) {
  const parts = []
  const textOf = (content) => {
    if (typeof content === "string") return content
    if (!Array.isArray(content)) return ""
    return content
      .map((b) => {
        if (b?.type === "text") return b.text || ""
        if (b?.type === "tool_result") return `[tool result] ${textOf(b.content)}`
        if (b?.type === "tool_use") return `[tool call ${b.name}] ${JSON.stringify(b.input ?? {})}`
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  const system = textOf(body.system)
  if (system) parts.push(system)
  const messages = Array.isArray(body.messages) ? body.messages : []
  if (messages.length === 1 && !system) return textOf(messages[0].content)
  for (const m of messages) {
    parts.push(`${m.role === "assistant" ? "Assistant" : "User"}: ${textOf(m.content)}`)
  }
  parts.push("Assistant:")
  return parts.join("\n\n")
}

// runTurn sends one prompt over ACP and resolves { text, stopReason }.
// onText streams chunks as they arrive.
export async function runTurn({ model, prompt, onText, signal } = {}) {
  let text = ""
  const { conn, session, cleanup } = await openSession({
    onText: (chunk) => {
      text += chunk
      onText?.(chunk)
    },
  })
  try {
    if (model) {
      await conn.request("session/set_config_option", {
        sessionId: session.sessionId,
        configId: "model",
        value: model,
      }, 30_000)
    }
    // "ask" mode + rejected permissions: the agent answers, it does not act.
    await conn.request("session/set_config_option", {
      sessionId: session.sessionId,
      configId: "mode",
      value: "ask",
    }, 30_000).catch(() => {})
    const onAbort = () => conn.notify("session/cancel", { sessionId: session.sessionId })
    signal?.addEventListener?.("abort", onAbort, { once: true })
    try {
      const result = await conn.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: prompt }],
      }, 10 * 60_000)
      return { text, stopReason: result?.stopReason || "end_turn" }
    } finally {
      signal?.removeEventListener?.("abort", onAbort)
    }
  } finally {
    cleanup()
  }
}

function anthropicMessage(model, text, stopReason) {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 14)}`,
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: stopReason === "max_tokens" ? "max_tokens" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  }
}

function sseResponse(model, body, signal) {
  const encoder = new TextEncoder()
  const id = `msg_${Math.random().toString(36).slice(2, 14)}`
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event, data) =>
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      send("message_start", {
        type: "message_start",
        message: { ...anthropicMessage(model, "", "end_turn"), id, content: [] },
      })
      send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      })
      try {
        const { stopReason } = await runTurn({
          model,
          prompt: flattenPrompt(body),
          signal,
          onText: (chunk) =>
            send("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: chunk },
            }),
        })
        send("content_block_stop", { type: "content_block_stop", index: 0 })
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason === "max_tokens" ? "max_tokens" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 0 },
        })
        send("message_stop", { type: "message_stop" })
      } catch (error) {
        send("error", { type: "error", error: { type: "api_error", message: String(error?.data || error?.message || error) } })
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  })
}

export async function handle(input, init = {}) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || ""
  let body
  try {
    const raw = init.body != null
      ? (typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
      : (typeof input?.text === "function" ? await input.text() : "")
    body = JSON.parse(raw)
  } catch {
    return jsonError(400, "the request isn't JSON")
  }
  if (!body || !Array.isArray(body.messages)) return jsonError(400, "the request has no messages")
  if (/\/count[_-]tokens(?:$|[/?#])/i.test(url)) {
    return new Response(JSON.stringify({ input_tokens: Math.ceil(flattenPrompt(body).length / 4) }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  if (!/\/messages(?:$|[?#])/.test(url)) {
    return jsonError(404, `Agentastic serves Anthropic Messages, not ${new URL(url, BASE_URL).pathname}`)
  }
  const model = body.model || "agentastic:code-free"
  if (body.stream) return sseResponse(model, body, init.signal)
  try {
    const { text, stopReason } = await runTurn({ model, prompt: flattenPrompt(body), signal: init.signal })
    return new Response(JSON.stringify(anthropicMessage(model, text, stopReason)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  } catch (error) {
    const message = String(error?.data || error?.message || error)
    const signedOut = /sign in/i.test(message)
    return jsonError(signedOut ? 401 : 502, `Agentastic: ${message}`, {
      headers: signedOut ? { "X-Magpie-Sign-In": "expired" } : undefined,
    })
  }
}

// startLogin runs `agentastic login --no-browser`: it prints a URL to open
// on any device, then reads the one-time code from stdin.
function startLogin() {
  return new Promise((resolve, reject) => {
    const child = spawn(findAgentastic(), ["login", "--no-browser"], {
      env: cliEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    let out = ""
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try { child.kill("SIGKILL") } catch {}
        reject(new Error("agentastic login printed no sign-in URL within 30s"))
      }
    }, 30_000)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    // the sign-in URL and prompt go to stderr (verified on 0.28.1)
    const onData = (chunk) => {
      out += chunk
      const url = out.match(/https:\/\/\S+/)?.[0]
      if (url && !settled) {
        settled = true
        clearTimeout(timer)
        resolve({
          url,
          finish: (code) =>
            new Promise((res) => {
              let rest = ""
              child.stdout.on("data", (c) => { rest += c })
              child.stderr.on("data", (c) => { rest += c })
              child.on("exit", (exitCode) => {
                if (exitCode === 0) res({ type: "success", key: "agentastic-cli" })
                else res({ type: "failed", error: rest.trim().split(/\r?\n/).pop() || `agentastic login exited ${exitCode}` })
              })
              child.stdin.write(String(code).trim() + "\n")
            }),
          cancel: () => { try { child.kill("SIGKILL") } catch {} },
        })
      }
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.on("error", (error) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`couldn't start agentastic (${findAgentastic()}): ${error.message}. Install it: curl -fsSL https://releases.agentastic.ai/agent/install.sh | sh`))
      }
    })
    child.on("exit", (exitCode) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`agentastic login exited ${exitCode} before printing a URL: ${out.trim().split(/\r?\n/).pop() || ""}`))
      }
    })
  })
}

export const AgentasticPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    const was = cfg.provider[PROVIDER_ID] ?? {}
    cfg.provider[PROVIDER_ID] = {
      npm: NPM_ANTHROPIC,
      api: BASE_URL,
      models: Object.fromEntries(FALLBACK_MODELS.map((m) => [m.value, modelEntry(m)])),
      ...was,
      name: was.name || PROVIDER_NAME,
    }
  },
  auth: {
    provider: PROVIDER_ID,
    methods: [
      {
        type: "oauth",
        label: "Sign in with Agentastic",
        labels: { zh: "使用 Agentastic 登录", "zh-TW": "使用 Agentastic 登入" },
        authorize: async () => {
          let login
          try {
            login = await startLogin()
          } catch (error) {
            return { type: "failed", error: error.message }
          }
          return {
            url: login.url,
            instructions: "Open the link, sign in to Agentastic, then paste the one-time code it shows.",
            method: "code",
            cancel: () => login.cancel(),
            callback: async (code) => login.finish(code),
          }
        },
      },
    ],
    loader: async () => ({
      baseURL: BASE_URL,
      apiKey: "agentastic-cli",
      fetch: async (input, init = {}) => {
        try {
          return await handle(input, init)
        } catch (error) {
          return jsonError(502, `Agentastic: ${error?.message || error}`)
        }
      },
    }),
  },
  provider: {
    id: PROVIDER_ID,
    npm: NPM_ANTHROPIC,
    models: async () => listModels(),
  },
})

export const _internal = { findAgentastic, flattenPrompt, listModels, runTurn, handle }
export default { id: PROVIDER_ID, server: AgentasticPlugin }
