// Minimal ACP (Agent Client Protocol) JSON-RPC 2.0 client over stdio,
// one JSON message per line. Pattern follows magpie-community's ACP
// plugins (agy-cli / mistral-vibe), written fresh for this prototype.
import { spawn } from "node:child_process"

export class AcpError extends Error {
  constructor(code, message, data) {
    super(message || `ACP error ${code}`)
    this.code = code
    this.data = data
  }
}

export class AcpConnection {
  constructor(child, { onRequest, onNotify, onExit } = {}) {
    this.child = child
    this.onRequest = onRequest
    this.onNotify = onNotify
    this.nextId = 0
    this.pending = new Map()
    this.buffer = ""
    this.closed = false
    this.stderr = ""
    child.stdin?.on("error", () => {})
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => this.#onData(chunk))
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8192)
    })
    child.on("exit", (code, signal) => {
      const why = new Error(
        `agentastic acp exited (${signal || code})${this.stderr ? ": " + this.stderr.trim().split(/\r?\n/).pop() : ""}`,
      )
      this.close(why)
      onExit?.(why)
    })
    child.on("error", (error) => {
      this.close(error)
      onExit?.(error)
    })
  }

  request(method, params, timeoutMs = 0) {
    if (this.closed) return Promise.reject(new Error(`agentastic acp closed before ${method}`))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`agentastic acp didn't answer ${method} within ${Math.round(timeoutMs / 1000)}s`))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)
      this.#write({ jsonrpc: "2.0", id, method, params }, (err) => {
        if (entry.timer) clearTimeout(entry.timer)
        this.pending.delete(id)
        reject(err)
      })
    })
  }

  notify(method, params) {
    if (!this.closed) this.#write({ jsonrpc: "2.0", method, params })
  }

  close(err) {
    if (this.closed) return
    this.closed = true
    const reason = err || new Error("agentastic acp connection closed")
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(reason)
    }
    this.pending.clear()
  }

  kill() {
    this.close()
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      try { child.kill("SIGKILL") } catch {}
    }
  }

  #write(msg, onError) {
    try {
      this.child.stdin.write(JSON.stringify(msg) + "\n")
    } catch (err) {
      onError?.(err)
    }
  }

  #onData(chunk) {
    this.buffer += chunk
    let nl
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue // a log line on stdout is not a message
      }
      this.#dispatch(msg)
    }
  }

  async #dispatch(msg) {
    if (!msg || typeof msg !== "object") return
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (msg.error) entry.reject(new AcpError(msg.error.code, msg.error.message, msg.error.data))
      else entry.resolve(msg.result)
      return
    }
    if (typeof msg.method !== "string") return
    if (msg.id === undefined) {
      try { this.onNotify?.(msg.method, msg.params ?? {}) } catch {}
      return
    }
    let result
    try {
      result = await this.onRequest?.(msg.method, msg.params ?? {})
    } catch (error) {
      this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(error?.message || error) } })
      return
    }
    if (result === undefined) {
      this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `${msg.method} is not supported` } })
      return
    }
    this.#write({ jsonrpc: "2.0", id: msg.id, result })
  }
}

export function spawnAcp(file, args, { cwd, env } = {}) {
  return spawn(file, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  })
}
