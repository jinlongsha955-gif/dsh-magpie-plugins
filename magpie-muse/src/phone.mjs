// 手机桥客户端：直连 DSH App 的 unix abstract socket，说 MCP（JSON-RPC over stdio 语义）
// 依据：/opt/dsh-app/phone/relay.cjs（同一个 bridge.json 与 token 握手）
import net from "node:net"
import { readFileSync, existsSync } from "node:fs"

const BRIDGE = "/var/lib/dsh-app/phone/bridge.json"

let state = null

function readConfig() {
  if (!existsSync(BRIDGE)) throw new Error("手机桥不可用（找不到 " + BRIDGE + "）")
  const cfg = JSON.parse(readFileSync(BRIDGE, "utf8"))
  if (!cfg?.abstract && !cfg?.tcpPort) throw new Error("手机桥配置缺 abstract/tcpPort")
  return cfg
}

function connect() {
  return new Promise((resolve, reject) => {
    const cfg = readConfig()
    const opts = cfg.tcpPort ? { host: "127.0.0.1", port: cfg.tcpPort } : { path: "\0" + cfg.abstract }
    const sock = net.connect(opts)
    const ctx = { sock, buf: "", pending: new Map(), nextId: 1, ready: false, tools: [] }
    const fail = (e) => reject(e)

    sock.once("error", fail)
    sock.once("connect", () => {
      sock.removeListener("error", fail)
      sock.write(JSON.stringify({ dshPhone: 1, token: String(cfg.token || "") }) + "\n")
      sock.on("data", (d) => {
        ctx.buf += d.toString("utf8")
        let i
        while ((i = ctx.buf.indexOf("\n")) >= 0) {
          const line = ctx.buf.slice(0, i)
          ctx.buf = ctx.buf.slice(i + 1)
          if (!line.trim()) continue
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          const p = msg.id !== undefined ? ctx.pending.get(msg.id) : undefined
          if (!p) continue
          ctx.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error).slice(0, 300)))
          else p.resolve(msg.result)
        }
      })
      sock.on("error", () => { ctx.ready = false; state = null })
      sock.on("close", () => { ctx.ready = false; state = null })
      ctx.call = (method, params) => new Promise((res, rej) => {
        const id = ctx.nextId++
        ctx.pending.set(id, { resolve: res, reject: rej })
        sock.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
        setTimeout(() => {
          if (ctx.pending.has(id)) { ctx.pending.delete(id); rej(new Error("手机桥调用超时：" + method)) }
        }, 60000)
      })
      ctx.ready = true
      resolve(ctx)
    })
    setTimeout(() => reject(new Error("连接手机桥超时")), 8000)
  })
}

async function ensure() {
  if (state?.ready) return state
  const ctx = await connect()
  const init = await ctx.call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "magpie-muse", version: "1.0" },
  })
  ctx.sock.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
  const list = await ctx.call("tools/list", {})
  ctx.tools = (list?.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
  ctx.serverInfo = init?.serverInfo
  state = ctx
  return ctx
}

export async function phoneTools() {
  const ctx = await ensure()
  return ctx.tools
}

/** 调用一个手机工具，返回文本结果 */
export async function phoneCall(name, args = {}) {
  const ctx = await ensure()
  if (!ctx.tools.some((t) => t.name === name)) {
    throw new Error("没有这个手机工具：" + name + "（可用：" + ctx.tools.map((t) => t.name).join(", ") + "）")
  }
  const r = await ctx.call("tools/call", { name, arguments: args ?? {} })
  const parts = Array.isArray(r?.content) ? r.content : []
  const text = parts.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("\n")
  return { isError: Boolean(r?.isError), text: text.slice(0, 12000) }
}

export function phoneClose() {
  try { state?.sock?.destroy() } catch {}
  state = null
}