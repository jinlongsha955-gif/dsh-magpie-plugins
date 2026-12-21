// Meta Model API（api.meta.ai/v1）工具调用支持
// 依据：dev.meta.ai/docs/cookbook/tool-function-calling
//       TheStreamCode/opencode-muse-auth AUTH_CONTRACT.md（设备码换 inference key）
//       TheStreamCode/dsh-muse-code src/adapter.ts（内置工具名冲突会 403）
//
// 与 hatch-api 的 chat.stream 不同：这里是标准 OpenAI Chat Completions，
// 支持 tools / tool_choice:"auto" / 多轮 role:"tool"。

import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

export const META_API = "https://api.meta.ai/v1"
export const META_BASE = "https://api.meta.ai"
export const DEVICE_AUTH_URL = "https://auth.meta.com/oidc/device/authorization/"
export const DEVICE_TOKEN_URL = "https://auth.meta.com/oidc/device/token/"
export const KEY_MINT_URL = "https://api.meta.ai/muse-code/key"
export const CLIENT_ID = "1031625952748946"

// 扁平工具名若撞上 Meta 内置工具会 403 client_attestation_denied
export const COLLIDING_TOOL_NAMES = new Set([
  "workflow", "read_file", "write_file", "edit_file", "bash", "bash_input", "search",
  "web_search", "web_fetch", "powershell", "powershell_input", "read_memory", "add_memory",
  "edit_memory", "read_skill", "write_todos", "monitor", "work_status", "work_list",
  "work_stop", "snooze_reminder", "apply_patch", "shell", "create_goal", "get_goal",
  "update_goal", "report_progress", "request_user_input", "cron_create", "cron_delete",
  "cron_list", "send_session_message", "list_peer_sessions", "subagent_send_message",
  "subagent_cancel", "subagent_spawn", "subagent_status", "subagent_wait",
  "subagent_read_result", "tool_search",
])

export function aliasToolName(name) {
  return "client_" + name
}

/** 把请求里的 tools 与历史 tool_calls / tool_choice 改名，返回反向映射 */
export function aliasRequest(body) {
  const reverse = new Map()
  const tools = body?.tools
  if (Array.isArray(tools)) {
    body = { ...body, tools: tools.map((t) => {
      if (!t || t.type !== "function" || typeof t.function?.name !== "string") return t
      if (!COLLIDING_TOOL_NAMES.has(t.function.name)) return t
      const alias = aliasToolName(t.function.name)
      reverse.set(alias, t.function.name)
      return { ...t, function: { ...t.function, name: alias } }
    }) }
  }
  const msgs = body?.messages
  if (Array.isArray(msgs)) {
    body = { ...body, messages: msgs.map((m) => {
      if (!m || m.role !== "assistant" || !Array.isArray(m.tool_calls)) return m
      return { ...m, tool_calls: m.tool_calls.map((tc) => {
        const n = tc?.function?.name
        if (typeof n !== "string" || !COLLIDING_TOOL_NAMES.has(n)) return tc
        const alias = aliasToolName(n)
        reverse.set(alias, n)
        return { ...tc, function: { ...tc.function, name: alias } }
      }) }
    }) }
  }
  if (body?.tool_choice && typeof body.tool_choice === "object" && body.tool_choice.function?.name) {
    const n = body.tool_choice.function.name
    if (COLLIDING_TOOL_NAMES.has(n)) {
      const alias = aliasToolName(n)
      reverse.set(alias, n)
      body = { ...body, tool_choice: { ...body.tool_choice, function: { ...body.tool_choice.function, name: alias } } }
    }
  }
  return { body, reverse }
}

/** 把响应里的 tool_calls 名字改回来 */
export function restoreResponse(value, reverse) {
  if (!value || !reverse?.size) return value
  const fix = (obj) => {
    if (!obj || typeof obj !== "object") return obj
    if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const n = tc?.function?.name
        if (n && reverse.has(n)) tc.function.name = reverse.get(n)
      }
    }
    return obj
  }
  const choices = value.choices
  if (Array.isArray(choices)) for (const c of choices) fix(c?.message)
  return value
}

/** 配置/凭据文件：~/.config/magpie/magpie-muse/meta-key.json */
export function metaKeyFile() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh")
  return join(home, "..", ".config", "magpie", "magpie-muse", "meta-key.json")
}
export function readMetaAuth() {
  try {
    const f = metaKeyFile()
    if (!existsSync(f)) return null
    return JSON.parse(readFileSync(f, "utf8"))
  } catch { return null }
}
export function writeMetaAuth(obj) {
  try { writeFileSync(metaKeyFile(), JSON.stringify(obj, null, 1), "utf8") } catch {}
}

/** 用 identity token（OAuth access token）换 inference key */
export async function mintInferenceKey(identityToken) {
  const r = await fetch(KEY_MINT_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: "Bearer " + identityToken,
      "content-type": "application/json",
      "x-api-version": "1.0.0",
    },
    body: "{}",
  })
  if (!r.ok) throw new Error("mint HTTP " + r.status)
  const j = await r.json()
  if (!j?.api_key) throw new Error("mint 没有 api_key")
  return j.api_key
}

/** 设备码：申请 device_code + 用户可打开的 url 与 code */
export async function startDeviceAuth() {
  const body = new URLSearchParams({ client_id: CLIENT_ID, scope: "openid profile email" })
  const r = await fetch(DEVICE_AUTH_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  })
  const t = await r.text()
  let j; try { j = JSON.parse(t) } catch { j = { raw: t.slice(0, 300) } }
  if (!r.ok) throw new Error("device auth HTTP " + r.status + " " + (j.raw || j.error || ""))
  return j
}

/** 轮询 token 端点，返回 access_token（authorization_pending / slow_down 会重试） */
export async function pollDeviceToken({ deviceCode, interval = 5, timeoutMs = 300000 }) {
  const t0 = Date.now()
  let wait = Math.max(1, Number(interval) || 5)
  for (;;) {
    if (Date.now() - t0 > timeoutMs) throw new Error("device token timeout")
    await new Promise((r) => setTimeout(r, wait * 1000))
    const r = await fetch(DEVICE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: CLIENT_ID }),
    })
    const j = await r.json().catch(() => ({}))
    if (j.access_token) return j
    if (j.error === "slow_down") { wait += 5; continue }
    if (j.error === "authorization_pending") continue
    throw new Error("device token " + (j.error || r.status))
  }
}

/** 列出 Meta Model API 的模型（需要 inference key） */
export async function listModels(apiKey) {
  const r = await fetch(META_API + "/models", { headers: { authorization: "Bearer " + apiKey, accept: "application/json" } })
  if (!r.ok) throw new Error("meta models HTTP " + r.status)
  const j = await r.json()
  return (j.data ?? j.models ?? []).map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean)
}

/** 带 tools 的 Chat Completions 调用 */
export async function chatWithTools({ apiKey, model, messages, tools, toolChoice = "auto", signal }) {
  let body = { model, messages }
  if (Array.isArray(tools) && tools.length) { body.tools = tools; body.tool_choice = toolChoice }
  const aliased = aliasRequest(body)
  const r = await fetch(META_API + "/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(aliased.body),
    signal,
  })
  const t = await r.text()
  let j; try { j = JSON.parse(t) } catch { j = null }
  if (!r.ok) {
    const err = new Error("meta chat HTTP " + r.status + " " + t.slice(0, 200))
    err.status = r.status
    throw err
  }
  return restoreResponse(j, aliased.reverse)
}
