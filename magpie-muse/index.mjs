// magpie-muse：Meta Muse (muse.ai) 的 Magpie 插件（纯协议，无浏览器）
// 多账号：Magpie 每个账号一份 auth（accountId 区分）；账号池在插件内
// 额度：auth.usage 返回每周用量窗口
// 工具调用：模型声明 toolcall
import { MuseConnection } from "./src/proto.mjs"
import { phoneCall, phoneTools } from "./src/phone.mjs"
import { probeAll, probeServer, chatVia, chatWithSchedule, sshExec, readServers, upsertServer, removeServer, serverModels } from "./src/servers.mjs"
import { chatWithTools, readMetaAuth, writeMetaAuth, mintInferenceKey, startDeviceAuth, pollDeviceToken, aliasRequest, restoreResponse, META_API, listModels } from "./src/meta.mjs"

const PROVIDER = "muse"
const PROVIDER_NAME = "Meta Muse"
const ICON = "data:image/svg+xml;base64," + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#0866ff"/><path d="M7 15V9l5 4 5-4v6" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>'
).toString("base64")

const MODEL_ID = "muse-spark"
const MODEL_NAME = "Muse Spark"
const IMAGE_MODEL_ID = "muse-image"
const IMAGE_MODEL_NAME = "Muse Image"
const VIDEO_MODEL_ID = "muse-video"
const VIDEO_MODEL_NAME = "Muse Video"
const HATCH_API = "https://hatch-api.meta.ai"
// 本机媒体生成服务（muse-serve）：POST /generate → { jobId }，GET /job?jobId= → { status, url, file }
const MUSE_SERVE = process.env.MAGPIE_MUSE_SERVE || "http://127.0.0.1:48733"

// 静态模型表（config 钩子）——未登录也要有
const STATIC_MODELS = {
  [MODEL_ID]: {
    id: MODEL_ID, name: MODEL_NAME,
    reasoning: true, tool_call: true, attachment: true,
    modalities: { input: ["text", "image"], output: ["text", "image", "video"] },
    limit: { context: 200000, output: 32000 },
  },
  [IMAGE_MODEL_ID]: {
    id: IMAGE_MODEL_ID, name: IMAGE_MODEL_NAME,
    modalities: { input: ["text"], output: ["image"] },
  },
  [VIDEO_MODEL_ID]: {
    id: VIDEO_MODEL_ID, name: VIDEO_MODEL_NAME,
    modalities: { input: ["text"], output: ["video"] },
  },
}

// ---------- 账号/连接池 ----------
const pool = new Map()   // accountId -> MuseConnection
// 本轮 sendfile 待弹出的文件卡（runChat 取走后清空）
const pendingFileCards = new Map()

function accessOf(auth) {
  const t = auth?.access ?? auth?.key ?? ""
  return typeof t === "string" ? t : ""
}

// ---------- 视频失败账号的冷却标记 ----------
// 某个账号的视频生成失败（没拿到视频）→ 记下来，停用到到期时间（默认 7 天）。
// 到期自动恢复，不需要手动清。用户 2026-12-20 要求：停用一周，每周恢复一次。
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const VIDEO_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000
function cooldownFile() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh")
  const dir = join(home, "dsh-go", "plugins", "local-muse-poster")
  try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }) } catch {}
  return join(dir, "video-cooldown.json")
}
function readCooldown() {
  try {
    const f = cooldownFile()
    if (!existsSync(f)) return {}
    const j = JSON.parse(readFileSync(f, "utf8"))
    return j && typeof j === "object" ? j : {}
  } catch { return {} }
}
function writeCooldown(map) {
  try { writeFileSync(cooldownFile(), JSON.stringify(map, null, 1), "utf8") } catch {}
}
function isVideoCoolingDown(key) {
  const map = readCooldown()
  const until = Number(map[key]?.until || 0)
  if (!until) return false
  if (Date.now() >= until) {
    delete map[key]
    writeCooldown(map)
    return false
  }
  return true
}
function markVideoFailure(key, reason) {
  const map = readCooldown()
  map[key] = { until: Date.now() + VIDEO_COOLDOWN_MS, reason: String(reason || "").slice(0, 200), at: Date.now() }
  writeCooldown(map)
  console.log("[muse] 账号 " + key + " 视频生成失败，停用 7 天（至 " + new Date(map[key].until).toISOString() + "）")
}
function clearVideoFailure(key) {
  const map = readCooldown()
  if (map[key]) { delete map[key]; writeCooldown(map) }
}

async function hatchVms(abraToken) {
  const r = await fetch(`${HATCH_API}/hatch/fetch_vms?notary_token=true`, {
    headers: { authorization: "Bearer " + abraToken, accept: "application/json", "X-API-Version": "1.0.0" },
  })
  if (!r.ok) throw new Error("fetch_vms HTTP " + r.status)
  const j = await r.json()
  return j.vm_list ?? []
}

async function wakeVm(abraToken, vmId) {
  await fetch(`${HATCH_API}/hatch/vm/wake`, {
    method: "POST",
    headers: { authorization: "Bearer " + abraToken, accept: "application/json", "X-API-Version": "1.0.0", "content-type": "application/json" },
    body: JSON.stringify({ vm_id: vmId, retry_count: 0, connect_attempt_id: crypto.randomUUID() }),
  })
}

// ---------- 暴露给 Muse 的设备命令（= 免订阅的工具调用） ----------
// Muse 通过 link.invoke 调用，我们回 link.result。命令声明格式照官方 gadget SDK。
const MUSE_COMMANDS = {
  "magpie.time": {
    description: "Return the current date and time and hostname of the Magpie host (the user's phone).",
    required: {},
    optional: { tz: { type: "string", description: "IANA timezone. Default UTC." } },
    timeout_ms: 10000,
  },
  "magpie.shell": {
    description: "Run a shell command on the Magpie host (the user's phone, Ubuntu in proot) and return stdout, stderr and exit code. Output is truncated to 24 KiB.",
    required: { command: { type: "string", description: "Shell command line to run." } },
    optional: {
      cwd: { type: "string", description: "Working directory. Default /root/workspace." },
      timeout_ms: { type: "integer", description: "Kill after this long. Default 30000, max 120000." },
    },
    timeout_ms: 125000,
  },
  "magpie.phone": {
    description: "Control the user's Android phone through the DSH phone bridge. Pass action = a phone tool name, args = its parameters object. REQUIRED args per action (missing them errors out): screen:{} (returns s<N> screen id and [n] element ids, ids valid only on that screen); tap:{screen:\"s3\", id:12} or {text:\"昵称\"}; type:{text:\"..\"} optional {id:n}; key:{key:\"back|home|recents|notifications\"}; open:{app:\"com.tencent.mobileqq\"} or {url}; scroll:{direction:\"down\"} optional {screen,id}; collect:{screen:\"s3\", list:6} both mandatory; apps:{}; intent:{kind:\"sms_draft|dial|alarm|timer|calendar|share|navigate|settings\",...}; notify:{title,text}; clipboard:{set} or {get:true}; run:{steps:[...]}. Always screen first then act with ids from THAT screen. action='tools' for full schemas.",
    required: { action: { type: "string", description: "Phone tool name, or 'tools' to list them." } },
    optional: { args: { type: "object", description: "Arguments object for that tool." } },
    timeout_ms: 120000,
  },
  "magpie.chat": {
    description: "Ask another model through the local Magpie gateway (OpenAI-compatible) and return its reply. Use this to consult another provider/model available on this host.",
    required: { prompt: { type: "string", description: "Question for the other model." } },
    optional: { model: { type: "string", description: "Gateway model id, e.g. marvis/deepseek-v4.1-flash-official. Default the gateway's marvis route." } },
    timeout_ms: 90000,
  },
  "magpie.image": {
    description: "Generate a picture with Muse image model on this host and return the saved file path.",
    required: { prompt: { type: "string", description: "Picture description." } },
    optional: {},
    timeout_ms: 180000,
  },
  "magpie.server": {
    description: "Server gateway: manage and schedule across the user's servers. action='list' (registered servers), 'probe' (health of one or all), 'chat' (ask a model on a server: args {prompt, model, server?}), 'schedule' (unified: args {prompt, model, policy:'best'|'all', server?}), 'ssh' (run a shell command on a server: args {server, command}), 'add'/'remove' (registry: args {server:{id,label,kind,url,ssh,sshPort,priority,token,relayTokenFile,health}} or {serverId}).",
    required: { action: { type: "string", description: "list | probe | chat | schedule | ssh | add | remove" } },
    optional: { server: { type: "string", description: "Server id (local | us | altare) or omit for all." }, args: { type: "object", description: "Action-specific arguments." } },
    timeout_ms: 150000,
  },
  "magpie.sendfile": {
    description: "Make a file visible to the user as an attachment card. Pass the absolute path of a file that ALREADY EXISTS on the host (create it first with magpie.shell). Returns a dsh-go/media v1 payload with kind='file' so the app shows a downloadable file card.",
    required: { path: { type: "string", description: "Absolute path of an existing file on the Magpie host." } },
    optional: { title: { type: "string", description: "Optional display name." }, mime: { type: "string", description: "Optional mime type." } },
    timeout_ms: 20000,
  },
  "magpie.fetch": {
    description: "Fetch a URL from the Magpie host and return the HTTP status and up to 24 KiB of the body.",
    required: { url: { type: "string", description: "Absolute http(s) URL." } },
    optional: { method: { type: "string", description: "HTTP method. Default GET." } },
    timeout_ms: 30000,
  },
}

async function handleMuseCommand(command, params) {
  const { execFile } = await import("node:child_process")
  const os = await import("node:os")
  if (command === "magpie.time") {
    const tz = typeof params?.tz === "string" && params.tz ? params.tz : "UTC"
    let now = new Date().toISOString()
    try { now = new Date().toLocaleString("en-GB", { timeZone: tz }) } catch {}
    return { ok: true, payload: { now, tz, host: os.hostname() } }
  }
  if (command === "magpie.shell") {
    const cmd = String(params?.command ?? "").trim()
    if (!cmd) return { ok: false, error: "command required" }
    const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : "/root/workspace"
    const timeout = Math.min(Number(params?.timeout_ms) || 30000, 120000)
    return await new Promise((resolve) => {
      execFile("bash", ["-lc", cmd], { cwd, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const cut = (s) => String(s ?? "").slice(0, 24576)
        resolve({
          ok: !err,
          payload: { stdout: cut(stdout), stderr: cut(stderr), code: err?.code ?? 0 },
          ...(err && !err.code ? { error: String(err.message ?? err).slice(0, 300) } : {}),
        })
      })
    })
  }
  if (command === "magpie.phone") {
    const action = String(params?.action ?? "").trim()
    const args = params?.args && typeof params.args === "object" ? params.args : {}
    try {
      if (!action || action === "tools") {
        const ts = await phoneTools()
        return { ok: true, payload: { tools: ts.map((t) => ({ name: t.name, description: String(t.description ?? "").slice(0, 200) })) } }
      }
      const r = await phoneCall(action, args)
      return { ok: !r.isError, payload: { action, text: r.text } }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
    }
  }
  if (command === "magpie.chat") {
    const prompt = String(params?.prompt ?? "").trim()
    if (!prompt) return { ok: false, error: "prompt required" }
    const model = String(params?.model || "marvis/deepseek-v4.1-flash-official")
    try {
      const r = await fetch("http://127.0.0.1:3425/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream: false }),
        signal: AbortSignal.timeout(80000),
      })
      const t = await r.text()
      let j; try { j = JSON.parse(t) } catch { return { ok: false, error: "gateway non-json: " + t.slice(0, 120) } }
      const content = j?.choices?.[0]?.message?.content
      if (!content) return { ok: false, error: "gateway reply empty: " + t.slice(0, 160) }
      return { ok: true, payload: { model: j.model || model, reply: String(content).slice(0, 8000) } }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 200) }
    }
  }
  if (command === "magpie.image") {
    const prompt = String(params?.prompt ?? "").trim()
    if (!prompt) return { ok: false, error: "prompt required" }
    try {
      const r = await fetch(`${MUSE_SERVE}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, kind: "image" }), signal: AbortSignal.timeout(5000) }).catch(() => null)
      if (r && r.ok) {
        const j = await r.json()
        const id = j.jobId
        for (let i = 0; i < 60; i++) {
          await new Promise((res) => setTimeout(res, 3000))
          const st = await (await fetch(`${MUSE_SERVE}/job?jobId=` + encodeURIComponent(id))).json().catch(() => null)
          if (st?.status === "done") return { ok: true, payload: { file: st.file, url: st.url } }
          if (st?.status === "error") return { ok: false, error: String(st.error || "generate failed") }
        }
        return { ok: false, error: "image generation timed out" }
      }
      return { ok: false, error: "image worker unavailable on this host" }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 200) }
    }
  }
  if (command === "magpie.server") {
    const action = String(params?.action ?? "").trim()
    const args = params?.args && typeof params.args === "object" ? params.args : {}
    const serverId = params?.server || args?.server || args?.serverId
    try {
      if (action === "list") {
        const reg = readServers()
        return { ok: true, payload: { servers: reg.servers.map((s) => ({ id: s.id, label: s.label, kind: s.kind, url: s.url, ssh: s.ssh, priority: s.priority, note: s.note })) } }
      }
      if (action === "probe") {
        if (serverId) return { ok: true, payload: await probeServer(serverId) }
        return { ok: true, payload: await probeAll() }
      }
      if (action === "chat") {
        const prompt = String(args.prompt ?? "").trim()
        if (!prompt) return { ok: false, error: "prompt required" }
        const model = String(args.model || "muse/Muse Spark")
        const r = await chatVia(serverId, { model, prompt })
        return { ok: Boolean(r.ok), payload: r }
      }
      if (action === "schedule") {
        const prompt = String(args.prompt ?? "").trim()
        if (!prompt) return { ok: false, error: "prompt required" }
        const model = String(args.model || "muse/Muse Spark")
        const policy = String(args.policy || "best")
        const r = await chatWithSchedule({ serverId, policy, model, prompt })
        return { ok: Boolean(r.ok), payload: r }
      }
      if (action === "ssh") {
        const command = String(args.command ?? "").trim()
        if (!command) return { ok: false, error: "command required" }
        const r = await sshExec(serverId, command, { timeoutMs: Number(args.timeout_ms) || 30000 })
        return { ok: Boolean(r.ok), payload: r }
      }
      if (action === "add") {
        const entry = args.server && typeof args.server === "object" ? args.server : null
        if (!entry) return { ok: false, error: "args.server object required" }
        const r = upsertServer(entry)
        return { ok: Boolean(r.ok), payload: r }
      }
      if (action === "remove") {
        const id = serverId || args.serverId
        if (!id) return { ok: false, error: "server id required" }
        const r = removeServer(id)
        return { ok: Boolean(r.ok), payload: r }
      }
      return { ok: false, error: "unknown action: " + action }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
    }
  }
  if (command === "magpie.sendfile") {
    const path = String(params?.path ?? "").trim()
    if (!path) return { ok: false, error: "path required" }
    try {
      const { statSync } = await import("node:fs")
      const st = statSync(path)
      if (!st.isFile()) return { ok: false, error: "not a file: " + path }
      const name = String(params?.title || path.split("/").pop() || "file")
      const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || ""
      const mime = String(params?.mime || ({
        zip: "application/zip", md: "text/markdown", txt: "text/plain", json: "application/json",
        pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", mp4: "video/mp4",
      }[ext.toLowerCase()] || "application/octet-stream"))
      // 记下这次要弹出的文件（DSH 侧用 show_file 渲染成卡片）
      pendingFileCards.set(path, { path, name, mime, bytes: st.size, title: String(params?.title || name) })
      return { ok: true, payload: { path, name, mime, bytes: st.size, title: String(params?.title || name) } }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 200) }
    }
  }
  if (command === "magpie.fetch") {
    const url = String(params?.url ?? "")
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: "url must be http(s)" }
    const method = String(params?.method || "GET").toUpperCase()
    try {
      const r = await fetch(url, { method, signal: AbortSignal.timeout(25000) })
      const text = (await r.text()).slice(0, 24576)
      return { ok: r.ok, payload: { status: r.status, body: text } }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
    }
  }
  return { ok: false, error: "unknown command " + command }
}

async function ensureConnection(abraToken, accountId) {
  let vm = (await hatchVms(abraToken))[0]
  if (!vm) throw new Error("Muse 账号还没有分配 VM")
  if (vm.vm_state !== "RUNNING") {
    await wakeVm(abraToken, vm.vm_id)
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 2500))
      vm = (await hatchVms(abraToken))[0]
      if (vm?.vm_state === "RUNNING") break
    }
    if (vm?.vm_state !== "RUNNING") throw new Error("Muse VM 无法唤醒（state=" + vm?.vm_state + "）")
  }
  const poolKey = accountId + ":" + (abraToken.slice(-12))
  let conn = pool.get(poolKey)
  if (conn && !conn.closed) return conn
  conn = new MuseConnection({
    vmId: vm.vm_id,
    vmAuthToken: vm.vm_auth_token,
    proxy: process.env.MAGPIE_HTTPS_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.MAGPIE_HTTP_PROXY || undefined,
  })
  await conn.connect()
  await conn.registerDevice({ commands: MUSE_COMMANDS, onInvoke: handleMuseCommand })
  await conn.subscribe()
  pool.set(poolKey, conn)
  return conn
}

// ---------- OpenAI ↔ Muse 转换 ----------
function messagesToItems(messages, system) {
  const items = []
  const pushText = (t) => { if (t && t.trim() !== "") items.push({ type: "text", text: t }) }
  if (system) pushText(system)
  for (const m of messages ?? []) {
    if (!m || typeof m !== "object") continue
    const role = m.role
    const content = m.content
    if (role === "system") { pushText(typeof content === "string" ? content : textOf(content)); continue }
    if (role === "user") {
      if (typeof content === "string") { pushText(content); continue }
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === "text") pushText(part.text)
          else if (part?.type === "image_url" && part.image_url?.url) items.push({ type: "image", url: part.image_url.url })
        }
      }
      continue
    }
    if (role === "assistant") {
      const t = typeof content === "string" ? content : textOf(content)
      if (t) pushText(t)
      for (const tc of m.tool_calls ?? []) {
        pushText(`[调用工具 ${tc.function?.name ?? ""}] ${tc.function?.arguments ?? ""}`)
      }
      continue
    }
    if (role === "tool") { pushText(`[工具结果] ${typeof content === "string" ? content : textOf(content)}`); continue }
  }
  return items
}
function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("\n")
}

// SSE 输出（OpenAI chat.completion.chunk 形状）

/** 把 sendfile 登记的文件 → OpenAI tool_calls，让 DSH 自己执行 show_file 渲染卡片 */
function fileCardsToToolCalls(files, model) {
  const toolCalls = files.map((f, i) => ({
    id: "call_show_" + i + "_" + Date.now().toString(36),
    type: "function",
    function: { name: "show_file", arguments: JSON.stringify({ path: f.path, title: f.title || f.name }) },
  }))
  const id = "chatcmpl-" + crypto.randomUUID()
  const created = Math.floor(Date.now() / 1000)
  return {
    toolCalls, id, created, model,
    stream() {
      const enc = new TextEncoder()
      return new ReadableStream({ start(c) {
        c.enqueue(enc.encode(`data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: { role: "assistant", tool_calls: toolCalls.map((tc, i) => ({ index: i, ...tc })) }, finish_reason: null }],
        })}\n\n`))
        c.enqueue(enc.encode(`data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        })}\n\n`))
        c.enqueue(enc.encode("data: [DONE]\n\n"))
        c.close()
      } })
    },
    json() {
      return {
        id, object: "chat.completion", created, model,
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }
    },
  }
}

function sseResponse(text, { model, extra }) {
  const enc = new TextEncoder()
  const id = "chatcmpl-" + crypto.randomUUID()
  const stream = new ReadableStream({
    start(controller) {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
      if (text) controller.enqueue(enc.encode(chunk({ role: "assistant", content: text })))
      for (const m of extra ?? []) {
        if (m.error) continue
        if (m.kind === "image") controller.enqueue(enc.encode(chunk({ role: "assistant", content: [{ type: "image_url", image_url: { url: m.dataUrl } }] })))
        else controller.enqueue(enc.encode(chunk({ role: "assistant", content: [{ type: "text", text: `[video] ${m.dataUrl}` }] })))
      }
      controller.enqueue(enc.encode(chunk({}, "stop")))
      controller.enqueue(enc.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
}

async function runChat({ abraToken, accountId, messages, system, model, stream, expectMedia = false }) {
  const conn = await ensureConnection(abraToken, accountId)
  // 只把最近几轮对话转成简短 transcript 交给 Muse；
  // 不要把整段 DSH 系统提示塞进去（那会让 Muse 复述系统文字、答非所问）。
  // 上一次 magpie.sendfile 生成的媒体/文件卡（若存在）挂到返回体上，让 DSH 能渲染卡片
  const list = (messages ?? []).filter((m) => m && ["user", "assistant", "tool"].includes(m.role))
  const tail = list.slice(-8)
  const line = (m) => {
    const role = m.role === "assistant" ? "助手" : m.role === "tool" ? "工具结果" : "用户"
    let c = typeof m.content === "string" ? m.content : textOf(m.content)
    c = String(c ?? "").trim()
    if (m.role === "tool") c = c.slice(0, 600)
    return role + "：" + c
  }
  let text = tail.map(line).join("\n").slice(-8000)
  if (!text) {
    const lastUser = list.filter((m) => m.role === "user").pop()
    text = typeof lastUser?.content === "string" ? lastUser.content : textOf(lastUser?.content)
  }
  // 文件类请求：要求 Muse 必须真调用 magpie.shell 写文件，再用 magpie.sendfile 弹出文件卡，
  // 不能只在回复里说"已打包好"。没有这条规则时它只输出文字、不产生任何文件。
  const wantsFile = /(文件|文件夹|压缩包|zip|打包|导出|保存|下载|日报|报告|表格|文档|写|创建|生成)/i.test(text)
  if (wantsFile) {
    text += "\n\n【交付规则·必须严格遵守】产出文件时必须按顺序做完这三步，缺一步都不算完成：" +
            "① 调 magpie.shell 真正把文件写到磁盘（用绝对路径，先确认文件存在）；" +
            "② 紧接着调 magpie.sendfile，参数 path 填那个绝对路径——这是把文件卡弹到界面上的唯一方式，不调用界面就什么都看不到；" +
            "③ 回复里写出文件的绝对路径和字节数。" +
            "如果你只写了文件却忘了第 ② 步，就补调一次 magpie.sendfile；做不到就直说做不到，别声称已完成。"
  }
  const t0 = Date.now()
  console.log("[muse] sendChat start expectMedia=" + expectMedia)
  const r = await conn.sendChat(text, { collectMedia: true, expectMedia })
  console.log("[muse] sendChat done in " + Math.round((Date.now()-t0)/1000) + "s media=" + (r.media||[]).length)
  // 下载生成的图片/视频（fs.read 分块），转成 data URI
  const media = []
  for (const m of r.media ?? []) {
    try {
      const t1 = Date.now()
      const buf = await conn.fsRead(m.path)
      console.log("[muse] fsRead " + buf.length + " bytes in " + Math.round((Date.now()-t1)/1000) + "s")
      const mime = m.mime || (m.kind === "video" ? "video/mp4" : "image/webp")
      media.push({ kind: m.kind, mime, dataUrl: `data:${mime};base64,${buf.toString("base64")}`, width: m.width, height: m.height, bytes: buf.length })
    } catch (e) {
      media.push({ ...m, error: String(e?.message ?? e) })
    }
  }
  const files = Array.from(pendingFileCards.values())
  pendingFileCards.clear()
  return { text: r.text, media, model, files }
}

// ---------- 插件入口 ----------
export const MusePlugin = async (input) => ({
  config: (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: PROVIDER_NAME,
      npm: "@ai-sdk/openai-compatible",
      api: HATCH_API + "/v1",
      models: STATIC_MODELS,
    }
  },
  auth: {
    provider: PROVIDER,
    icon: ICON,
    maxConcurrency: 3,
    refreshLead: 5 * 60_000,
    methods: [{
      type: "api",
      label: "Muse 账号（登录 token）",
      placeholder: "粘贴 Muse 的 abra access token（或运行 muse-login 拿到）",
      prompts: [{ type: "text", key: "token", message: "Muse access token" }],
      async authorize(inputs) {
        const token = String(inputs?.token ?? "").trim()
        if (!token) throw new Error("缺少 token")
        // 验证 token 可用
        const vms = await hatchVms(token)
        return { type: "success", access: token, accountId: "muse-" + token.slice(-8), metadata: { token } }
      },
    }, {
      // Meta Model API（api.meta.ai/v1）工具调用用的 inference key。
      type: "api",
      label: "Meta Model API（工具调用）",
      placeholder: "粘贴 api.meta.ai 的 inference key（由设备码登录换取）",
      prompts: [{ type: "text", key: "key", message: "Meta Model API key" }],
      async authorize(inputs) {
        const key = String(inputs?.key ?? "").trim()
        if (!key) throw new Error("缺少 key")
        let model = "muse-spark-1.3"
        try { const ms = await listModels(key); if (ms.length) model = ms.includes("muse-spark-1.3") ? "muse-spark-1.3" : ms[0] } catch (e) { throw new Error("key 校验失败：" + String(e?.message ?? e)) }
        writeMetaAuth({ apiKey: key, model, at: Date.now() })
        return { type: "success", access: key, accountId: "meta-model-" + key.slice(-6), metadata: { metaKey: true, model } }
      },
    }],
    async refresh(auth) {
      return { access: accessOf(auth) }   // 1 年有效期，暂不刷新
    },
    async loader(getAuth) {
      const auth = await getAuth()
      const token = accessOf(auth)
      if (!token) return {}
      return {
        baseURL: HATCH_API + "/v1",
        apiKey: "muse",
        fetch: async (target, init) => {
          const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
          let body = init?.body
          let json = null
          if (typeof body === "string") { try { json = JSON.parse(body) } catch {} }
          if (!json) return new Response(JSON.stringify({ error: "empty body" }), { status: 400 })
          if (/\/images\/(?:generations|edits)\b/.test(url)) {
            const accountId = auth?.metadata?.accountId ?? auth?.accountId ?? "default"
            const result = await runChat({
              abraToken: token, accountId,
              messages: [{ role: "user", content: String(json.prompt ?? "") }],
              system: "", model: IMAGE_MODEL_ID, stream: false,
            })
            const img = (result.media ?? []).find((m) => m.kind === "image" && m.dataUrl)
            if (!img) return new Response(JSON.stringify({ error: "Muse 没有返回图片" }), { status: 502 })
            const m = /^data:([^;]+);base64,(.*)$/.exec(img.dataUrl) ?? []
            return new Response(JSON.stringify({
              created: Math.floor(Date.now() / 1000),
              data: [{ b64_json: m[2] ?? "", revised_prompt: result.text ?? "" }],
            }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
          }
          if (/\/videos(?:\/generations)?$/i.test(new URL(url).pathname) || /\/videos\/generations\b/.test(url)) {
            const accountId = auth?.metadata?.accountId ?? auth?.accountId ?? "default"
            const cooldownKey = auth?.metadata?.email ?? accountId
            if (isVideoCoolingDown(cooldownKey)) {
              const until = new Date(readCooldown()[cooldownKey]?.until || 0).toISOString()
              return new Response(JSON.stringify({ error: { message: `视频账号 ${cooldownKey} 已停用（生成失败标记），将于 ${until} 自动恢复`, type: "account_cooldown" } }), { status: 429, headers: { "content-type": "application/json; charset=utf-8" } })
            }
            const result = await runChat({
              abraToken: token, accountId,
              messages: [{ role: "user", content: String(json.prompt ?? "") }],
              system: "", model: MODEL_ID, stream: false, expectMedia: true,
            })
            const vid = (result.media ?? []).find((m) => m.kind === "video" && m.dataUrl)
            if (!vid) {
              markVideoFailure(cooldownKey, result.text || "no video returned")
              return new Response(JSON.stringify({ error: "Muse 没有返回视频（该账号已标记停用 7 天）" }), { status: 502 })
            }
            clearVideoFailure(cooldownKey)
            return new Response(JSON.stringify({
              created: Math.floor(Date.now() / 1000),
              data: [{ video_url: vid.dataUrl, revised_prompt: result.text ?? "" }],
              video_url: vid.dataUrl,
            }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
          }
          if (!/\/(?:chat\/completions|responses)\b/.test(url)) return new Response(JSON.stringify({ error: "unsupported route" }), { status: 404 })

          // 带 tools 的请求走 Meta Model API（标准 Chat Completions 支持工具调用）；
          // hatch chat.stream 不支持客户端 tools。
          const wantsTools = Array.isArray(json.tools) && json.tools.length > 0
          const meta = wantsTools ? readMetaAuth() : null
          const key = meta?.apiKey
          // 有 key：走 Meta Model API 官方工具调用；没有 key：忽略客户端 tools，落到下面的
          // hatch 路径——Muse 用自身内置工具 + 我们注册的设备命令（magpie.phone 等）干活，不再 401。
          if (wantsTools && key) {
            const sys = typeof json.system === "string" ? json.system : (Array.isArray(json.messages) ? json.messages.filter(m => m.role === "system").map(m => typeof m.content === "string" ? m.content : "").join("\n") : "")
            let messages = Array.isArray(json.messages) ? json.messages : []
            if (sys && !messages.some(m => m.role === "system")) messages = [{ role: "system", content: sys }, ...messages]
            const out = await chatWithTools({ apiKey: key, model: meta.model || json.model || "muse-spark-1.3", messages, tools: json.tools, toolChoice: "auto" })
            const msg = out?.choices?.[0]?.message ?? { role: "assistant", content: "" }
            const content = typeof msg.content === "string" ? msg.content : (Array.isArray(msg.content) ? msg.content.map(p => p?.text ?? "").join("") : "")
            const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls.map(tc => ({ id: tc.id, type: tc.type || "function", function: { name: tc.function?.name, arguments: tc.function?.arguments } })) : undefined
            const finish = toolCalls ? "tool_calls" : (out?.choices?.[0]?.finish_reason || "stop")
            if (json.stream === true) {
              const enc = new TextEncoder()
              const id = "chatcmpl-" + crypto.randomUUID()
              const stream = new ReadableStream({ start(c) {
                const chunk = (delta, fr = null) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: out?.model || json.model, choices: [{ index: 0, delta, finish_reason: fr }] })}\n\n`
                c.enqueue(enc.encode(chunk({ role: "assistant", content: content || undefined, ...(toolCalls ? { tool_calls: toolCalls } : {}) })))
                c.enqueue(enc.encode(chunk({}, finish)))
                c.enqueue(enc.encode("data: [DONE]\n\n")); c.close()
              } })
              return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
            }
            return new Response(JSON.stringify({
              id: "chatcmpl-" + crypto.randomUUID(), object: "chat.completion", created: Math.floor(Date.now() / 1000),
              model: out?.model || json.model,
              choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }],
              usage: out?.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
          }

          const accountId = auth?.metadata?.accountId ?? auth?.accountId ?? "default"
          const result = await runChat({
            abraToken: token, accountId,
            messages: json.messages, system: json.system ?? "",
            model: json.model ?? MODEL_ID, stream: json.stream === true,
          })
          const wantStream = json.stream === true
          // 有 sendfile 登记的文件，且本轮还没执行过 show_file → 转成 tool_calls 交给 DSH
          const pendingFiles = Array.isArray(result.files) ? result.files : []
          if (pendingFiles.length) {
            const msgs = Array.isArray(json.messages) ? json.messages : []
            let alreadyShown = false
            for (let i = msgs.length - 1; i >= 0; i--) {
              const role = msgs[i]?.role
              if (role === "tool") { alreadyShown = true; break }
              if (role === "user") break
            }
            if (!alreadyShown) {
              const tc = fileCardsToToolCalls(pendingFiles, result.model || json.model)
              return wantStream
                ? new Response(tc.stream(), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
                : new Response(JSON.stringify(tc.json()), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
            }
          }
          // 文本 + 媒体（图片/视频）合成 OpenAI content 数组
          const contentParts = []
          if (result.text) contentParts.push({ type: "text", text: result.text })
          for (const m of result.media ?? []) {
            if (m.error) { contentParts.push({ type: "text", text: `[${m.kind} 生成失败: ${m.error}]` }); continue }
            if (m.kind === "image") contentParts.push({ type: "image_url", image_url: { url: m.dataUrl } })
            else contentParts.push({ type: "text", text: `[${m.kind}] ${m.dataUrl}` })
          }
          const content = contentParts.length === 1 && contentParts[0].type === "text" ? contentParts[0].text : contentParts
          if (wantStream) return sseResponse(result.text, { model: result.model, extra: result.media })
          return new Response(JSON.stringify({
            id: "chatcmpl-" + Date.now(), object: "chat.completion", created: Math.floor(Date.now() / 1000),
            model: result.model,
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
        },
      }
    },
    async usage(getAuth) {
      const auth = await getAuth()
      const token = accessOf(auth)
      if (!token) return { error: "尚未登录 Muse", windows: [] }
      try {
        const r = await fetch(`${HATCH_API}/hatch/subscription`, {
          headers: { authorization: "Bearer " + token, accept: "application/json", "X-API-Version": "1.0.0" },
        })
        if (!r.ok) throw new Error("subscription HTTP " + r.status)
        const j = await r.json()
        const usage = j.usage ?? {}
        const percent = Number(usage.percent_used ?? 0)
        const resetsAt = usage.resets_at ? Number(usage.resets_at) * 1000 : undefined
        const windows = [{
          name: "每周用量",
          used: percent,
          resetsAt,
          display: `${percent}% used${j.usage_row_label ? " · " + j.usage_row_label : ""}`,
        }]
        if (j.topup_total) {
          const total = Number(j.topup_total)
          const left = Number(j.topup_balance ?? 0)
          windows.push({
            name: "额外 tokens",
            used: total > 0 ? Math.round(((total - left) / total) * 1000) / 10 : 0,
            display: `${Math.round((left / total) * 100)}% left · ${Math.round(left / 1e6)}M tokens`,
          })
        }
        // Meta Model API（工具调用）状态
        try {
          const meta = readMetaAuth()
          if (meta?.apiKey) windows.push({ name: "工具调用 (Meta API)", used: 0, display: "已配置 · 模型 " + String(meta.model || "muse-spark-1.3"), aside: true })
          else windows.push({ name: "工具调用 (Meta API)", used: 0, display: "未配置（需 Meta Model API key）", aside: true })
        } catch {}
        // 视频冷却状态展示给用户
        const cdKey = auth?.metadata?.email ?? auth?.accountId ?? ""
        const cd = readCooldown()[cdKey]
        if (cd && Number(cd.until) > Date.now()) {
          const days = Math.ceil((Number(cd.until) - Date.now()) / 86400000)
          windows.push({
            name: "视频账号状态",
            used: 100,
            display: `停用中，${days} 天后恢复（${new Date(cd.until).toLocaleDateString()}）`,
            aside: true,
          })
        }
        return {
          plan: j.tier?.name ?? "Muse",
          user: auth?.metadata?.email ?? auth?.accountId ?? "",
          windows,
        }
      } catch (e) {
        return { error: "额度查询失败：" + (e?.message ?? e), windows: [] }
      }
    },
  },
  provider: {
    id: PROVIDER,
    async models() {
      return {
        [MODEL_NAME]: {
          id: MODEL_ID, name: MODEL_NAME,
          api: { id: MODEL_ID, url: HATCH_API + "/v1", npm: "@ai-sdk/openai-compatible" },
          status: "active",
          capabilities: {
            reasoning: true, attachment: true, toolcall: true,
            input: { text: true, image: true, audio: false, video: false, pdf: false },
            output: { text: true, image: true, audio: false, video: true, pdf: false },
          },
          limit: { context: 200000, output: 32000 },
        },
        [IMAGE_MODEL_NAME]: {
          id: IMAGE_MODEL_ID, name: IMAGE_MODEL_NAME,
          api: { id: IMAGE_MODEL_ID, url: HATCH_API + "/v1", npm: "@ai-sdk/openai-compatible" },
          status: "active",
          capabilities: {
            reasoning: false, attachment: false, toolcall: false,
            input: { text: true, image: false, audio: false, video: false, pdf: false },
            output: { text: false, image: true, audio: false, video: false, pdf: false },
          },
        },
        [VIDEO_MODEL_NAME]: {
          id: VIDEO_MODEL_ID, name: VIDEO_MODEL_NAME,
          api: { id: VIDEO_MODEL_ID, url: HATCH_API + "/v1", npm: "@ai-sdk/openai-compatible" },
          status: "active",
          kind: "video",
          capabilities: {
            reasoning: false, attachment: false, toolcall: false,
            input: { text: true, image: false, audio: false, video: false, pdf: false },
            output: { text: false, image: false, audio: false, video: true, pdf: false },
          },
        },
      }
    },
  },
})


// =====================================================================
// 服务器网关 —— 作为 Magpie 的第二个供应商出现（具名导出以 Plugin 结尾）
// 账号 = 一台服务器；models 里每个模型 = 某台服务器上的某个模型
//   "local/muse/Muse Spark"  → 单独调度 local 的 Muse Spark
//   "local/auto"             → 让 local/统一调度（policy=best）处理
// =====================================================================
const SRV_PROVIDER = "server-gateway"
const SRV_NAME = "服务器网关"

/** 从服务器模型清单生成静态模型表（未登录也要有模型条目） */
function srvStaticModels() {
  let list = []
  try { list = serverModels() } catch {}
  const out = {}
  for (const it of list) {
    out[it.id] = {
      id: it.id, name: it.name,
      reasoning: true, tool_call: true, attachment: true,
      modalities: { input: ["text", "image"], output: ["text", "image", "video"] },
      limit: { context: 128000, output: 16000 },
    }
  }
  return out
}

export const ServerGatewayPlugin = async (input) => ({
  config: (cfg) => {
    cfg.provider ??= {}
    cfg.provider[SRV_PROVIDER] ??= {
      name: SRV_NAME,
      npm: "@ai-sdk/openai-compatible",
      api: "http://127.0.0.1:3425/v1",
      models: srvStaticModels(),
    }
  },
  auth: {
    provider: SRV_PROVIDER,
    icon: ICON,
    maxConcurrency: 2,
    refreshLead: 5 * 60_000,
    // 账号 = 一台服务器；登录表单选服务器 id，不需要密码（凭据在注册表里引用）
    methods: [{
      type: "api",
      label: "注册服务器（选 id）",
      placeholder: "填服务器 id（local / us / altare），或 new:新id=url",
      prompts: [{ type: "text", key: "server", message: "服务器 id（local / us / altare / new:xxx=url)" }],
      async authorize(inputs) {
        const s = String(inputs?.server ?? "").trim()
        if (!s) throw new Error("缺少服务器 id")
        if (s.startsWith("new:")) {
          const spec = s.slice(4)
          const eq = spec.indexOf("=")
          if (eq < 0) throw new Error("格式：new:id=url")
          const id = spec.slice(0, eq).trim(), url = spec.slice(eq + 1).trim()
          const r = upsertServer({ id, label: id, kind: /^https?:/.test(url) ? "gateway" : "ssh", url, priority: 50, health: "/v1/models" })
          if (!r.ok) throw new Error("保存失败")
          return { type: "success", access: id, accountId: id, metadata: { serverId: id } }
        }
        const srv = readServers().servers.find((x) => x.id === s)
        if (!srv) throw new Error("没有这台服务器：" + s + "（可选 " + readServers().servers.map((x) => x.id).join("/") + "）")
        return { type: "success", access: s, accountId: s, metadata: { serverId: s } }
      },
    }],
    async refresh(auth) { return { access: accessOf(auth) } },
    async loader(getAuth) {
      const auth = await getAuth()
      const serverId = accessOf(auth) || "local"
      return {
        baseURL: "http://127.0.0.1:3425/v1",
        apiKey: "server-gateway",
        fetch: async (target, init) => {
          const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
          const body = init?.body
          let json = null
          if (typeof body === "string") { try { json = JSON.parse(body) } catch {} }
          if (!json) return new Response(JSON.stringify({ error: "empty body" }), { status: 400 })
          if (!/\/(?:chat\/completions|responses)\b/.test(url)) return new Response(JSON.stringify({ error: "unsupported route" }), { status: 404 })
          const messages = Array.isArray(json.messages) ? json.messages : []
          const prompt = messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : textOf(m.content)).pop() || ""
          const model = String(json.model || "")
          const parts = model.split("/")
          let targetServer = serverId
          let targetModel = model
          // 模型名 "服务器id/模型id"：路由到指定服务器，并原样把剩下的当模型名
          const reg = readServers().servers
          const hit = reg.find((s) => model.startsWith(s.id + "/"))
          if (hit) {
            targetServer = hit.id
            targetModel = model.slice(hit.id.length + 1)
          }
          // auto 语义：xxx/auto = 该服务器用它的首个模型；纯 auto = 跨服务器按 priority 统一调度
          let out
          if (targetModel === "auto" || targetModel === "") {
            const srv = readServers().servers.find((x) => x.id === targetServer)
            const first = (srv?.models ?? [])[0]
            out = first ? await chatVia(targetServer, { model: first, prompt }) : await chatWithSchedule({ policy: "best", model: "muse/Muse Spark", prompt })
          } else if (model === "auto" || model === "") {
            out = await chatWithSchedule({ policy: "best", model: "muse/Muse Spark", prompt })
          } else {
            out = await chatVia(targetServer, { model: targetModel, prompt })
          }
          if (!out.ok) {
            return new Response(JSON.stringify({ error: { message: out.error || "server gateway failed", type: "server_gateway", server: targetServer } }), { status: 502, headers: { "content-type": "application/json; charset=utf-8" } })
          }
          const srvId = "chatcmpl-" + crypto.randomUUID()
          const srvCreated = Math.floor(Date.now() / 1000)
          const srvModel = out.model || targetModel
          // Magpie 以流式发请求：必须回 SSE，否则报 "did not stream: unexpected reply"
          if (json.stream === true) {
            const enc = new TextEncoder()
            const stream = new ReadableStream({ start(c) {
              const chunk = (delta, fr = null) => `data: ${JSON.stringify({ id: srvId, object: "chat.completion.chunk", created: srvCreated, model: srvModel, choices: [{ index: 0, delta, finish_reason: fr }] })}\n\n`
              c.enqueue(enc.encode(chunk({ role: "assistant", content: out.reply })))
              c.enqueue(enc.encode(chunk({}, "stop")))
              c.enqueue(enc.encode("data: [DONE]\n\n"))
              c.close()
            } })
            return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
          }
          return new Response(JSON.stringify({
            id: srvId, object: "chat.completion", created: srvCreated,
            model: srvModel,
            choices: [{ index: 0, message: { role: "assistant", content: out.reply }, finish_reason: "stop" }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
        },
      }
    },
    async usage(getAuth) {
      const auth = await getAuth()
      const serverId = accessOf(auth) || "local"
      const p = await probeServer(serverId)
      return { plan: "服务器网关", user: serverId, windows: [{ name: "健康", used: p.ok ? 0 : 100, display: p.ok ? "在线 · " + (p.ms ?? 0) + "ms" : "离线", aside: true }] }
    },
  },
  provider: {
    id: SRV_PROVIDER,
    async models() { return srvStaticModels() },
  },
})

export default MusePlugin
export const _internal = { MuseConnection, ensureConnection, runChat, chatWithTools, mintInferenceKey, startDeviceAuth, pollDeviceToken, readMetaAuth, writeMetaAuth, listModels }
