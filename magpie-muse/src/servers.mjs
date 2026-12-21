// 服务器网关：统一调度 / 单独调度
// 注册表存 ~/.config/magpie/magpie-muse/servers.json，首次运行写入默认项（只放非敏感字段）。
// 支持三类动作：
//   - 模型调度：把 OpenAI 兼容请求转发到某台服务器的 /v1
//   - 命令调度：ssh 到服务器执行一条命令，返回 stdout/stderr/exit
//   - 探测：HEAD/GET 该服务器的健康端点
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { homedir } from "node:os"
import { execFile } from "node:child_process"

function configDir() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh")
  return join(home, "..", ".config", "magpie", "magpie-muse")
}
function registryFile() { return join(configDir(), "servers.json") }

const DEFAULT_SERVERS = [
  {
    id: "local",
    label: "本机 Magpie 网关",
    kind: "gateway",
    url: "http://127.0.0.1:3425",
    ssh: "",
    models: ["muse/Muse Spark", "muse/Muse Image", "muse/Muse Video", "marvis/deepseek-v4.1-flash-official"],
    health: "/v1/models",
    priority: 0,
    note: "默认入口，当前会话所在主机",
  },
  {
    id: "us",
    label: "美国服务器 47.251.250.201",
    kind: "ssh",
    ssh: "root@47.251.250.201",
    port: 8080,
    url: "http://47.251.250.201:8080/muse",
    relayTokenFile: "/tmp/muse-relay-token",
    models: ["muse/Muse Spark", "muse/Muse Image", "muse/Muse Video", "marvis/deepseek-v4.1-flash-official"],
    health: "/v1/models",
    priority: 1,
    note: "公网中继（nginx /muse/ → relay → 手机网关）",
  },
  {
    id: "altare",
    label: "Altare 曼谷服务器",
    kind: "ssh",
    ssh: "root@185.207.8.47",
    sshPort: 25060,
    url: "http://185.207.8.47",
    models: [],
    health: "/",
    priority: 2,
    note: "SSH 握手被踢（kex_exchange_identification），暂不可用",
  },
]

export function readServers() {
  const f = registryFile()
  try {
    if (existsSync(f)) {
      const j = JSON.parse(readFileSync(f, "utf8"))
      if (Array.isArray(j?.servers)) return j
    }
  } catch {}
  const fresh = { v: 1, servers: DEFAULT_SERVERS }
  try {
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(f, JSON.stringify(fresh, null, 1), "utf8")
  } catch {}
  return fresh
}

export function writeServers(reg) {
  try { writeFileSync(registryFile(), JSON.stringify(reg, null, 1), "utf8"); return true } catch { return false }
}

export function getServer(id) {
  const reg = readServers()
  return (reg.servers ?? []).find((s) => s.id === id) ?? null
}

function tokenFor(server) {
  if (server.relayTokenFile && existsSync(server.relayTokenFile)) {
    try { return readFileSync(server.relayTokenFile, "utf8").trim() } catch {}
    return ""
  }
  return server.token || ""
}

function authHeaders(server, extra = {}) {
  const t = tokenFor(server)
  return t ? { ...extra, authorization: "Bearer " + t } : extra
}


/** 生成给 Magpie 供应商用的模型清单：每台服务器的每个模型一个条目，外加 auto */
export function serverModels() {
  const reg = readServers()
  const out = []
  for (const s of reg.servers ?? []) {
    const ms = Array.isArray(s.models) ? s.models : []
    for (const m of ms) out.push({ id: `${s.id}/${m}`, name: `${s.id} · ${m.split("/").pop()}`, server: s.id, model: m })
    out.push({ id: `${s.id}/auto`, name: `${s.id} · 自动（best）`, server: s.id, model: ms[0] || "muse/Muse Spark", auto: true })
  }
  return out
}

/** 探测一台服务器是否活着 */
export async function probeServer(id) {
  const s = getServer(id)
  if (!s) return { ok: false, error: "unknown server " + id }
  const base = String(s.url || "").replace(/\/$/, "")
  if (!/^https?:\/\//.test(base)) return { ok: false, error: "server has no http url" }
  const url = base + (s.health || "/")
  const t0 = Date.now()
  try {
    const r = await fetch(url, { headers: authHeaders(s, { accept: "application/json" }), signal: AbortSignal.timeout(8000) })
    return { ok: r.ok, status: r.status, ms: Date.now() - t0, id, url }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 200), ms: Date.now() - t0, id, url }
  }
}

/** 单独调度：向指定服务器的 /v1 发一次 chat */
export async function chatVia(id, { model, prompt, maxTokens }) {
  const s = getServer(id)
  if (!s) return { ok: false, error: "unknown server " + id }
  const base = String(s.url || "").replace(/\/$/, "")
  try {
    const r = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(s, { "content-type": "application/json" }),
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: prompt }], ...(maxTokens ? { max_tokens: maxTokens } : {}) }),
      signal: AbortSignal.timeout(120000),
    })
    const t = await r.text()
    let j = null
    try { j = JSON.parse(t) } catch {}
    const content = j?.choices?.[0]?.message?.content
    if (!r.ok || !content) return { ok: false, status: r.status, error: (j?.error?.message ?? t).slice(0, 300), server: id }
    return { ok: true, server: id, model: j.model || model, reply: String(content).slice(0, 8000) }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300), server: id }
  }
}

/** 调度策略：指定 serverId 走单独；all=并查；best=按 priority 升序第一个成功的 */
export async function chatWithSchedule({ serverId, policy = "best", model, prompt }) {
  if (serverId) {
    const r = await chatVia(serverId, { model, prompt })
    return { schedule: "single", serverId, tried: [serverId], ...r }
  }
  const reg = readServers()
  const list = (reg.servers ?? []).slice().sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
  if (policy === "all") {
    const results = await Promise.all(list.map(async (s) => ({ id: s.id, ...(await chatVia(s.id, { model, prompt })) })))
    const first = results.find((r) => r.ok)
    return { schedule: "all", tried: list.map((s) => s.id), results, ok: Boolean(first), ...(first ? { server: first.server, model: first.model, reply: first.reply } : {}) }
  }
  const tried = []
  for (const s of list) {
    tried.push(s.id)
    const r = await chatVia(s.id, { model, prompt })
    if (r.ok) return { schedule: "best", tried, ...r }
  }
  return { ok: false, schedule: "best", tried, error: "no server could answer" }
}

/** 在服务器上执行命令（ssh） */
export function sshExec(id, command, { timeoutMs = 30000 } = {}) {
  const s = getServer(id)
  if (!s) return Promise.resolve({ ok: false, error: "unknown server " + id })
  if (!s.ssh) return Promise.resolve({ ok: false, error: "server has no ssh target" })
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", ...(s.sshPort ? ["-p", String(s.sshPort)] : []), s.ssh, String(command)]
  return new Promise((resolve) => {
    execFile("ssh", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const cut = (x) => String(x ?? "").slice(0, 24000)
      resolve({ ok: !err, server: id, stdout: cut(stdout), stderr: cut(stderr), code: err?.code ?? 0, ...(err && !err.code ? { error: String(err.message ?? err).slice(0, 300) } : {}) })
    })
  })
}

/** 统一调度：并发探测所有服务器，返回健康表 */
export async function probeAll() {
  const reg = readServers()
  const list = reg.servers ?? []
  const results = await Promise.all(list.map((s) => probeServer(s.id)))
  return { servers: list.map((s) => ({ id: s.id, label: s.label, kind: s.kind, url: s.url, ssh: s.ssh, priority: s.priority, note: s.note })), health: results }
}

/** 添加/更新一台服务器 */
export function upsertServer(entry) {
  if (!entry?.id) return { ok: false, error: "id required" }
  const reg = readServers()
  const list = reg.servers ?? []
  const i = list.findIndex((s) => s.id === entry.id)
  if (i >= 0) list[i] = { ...list[i], ...entry }
  else list.push({ priority: 99, ...entry })
  reg.servers = list
  return { ok: writeServers(reg), servers: list.map((s) => s.id) }
}

export function removeServer(id) {
  const reg = readServers()
  const before = (reg.servers ?? []).length
  reg.servers = (reg.servers ?? []).filter((s) => s.id !== id)
  return { ok: writeServers(reg), removed: before - reg.servers.length }
}
