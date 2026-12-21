// Muse (muse.ai) 协议层：Noise XX + protobuf 帧 + 官方 Gadget 流程
// 已实测通过：Bearer 头鉴权 → Noise 握手 → /api/gadget/control + link.register
//              → /chat/subscribe → /chat/stream（官方 body）→ delta.text_append
// 参考: github.com/facebookincubator/muse-gadget-sdk (linux/src/musegadget/link_client.py)
import { createHash, createHmac, randomBytes, createCipheriv, createDecipheriv, createPublicKey, generateKeyPairSync, diffieHellman } from "node:crypto"

// ---------- Noise XX ----------
const PROTOCOL = "Noise_XX_25519_AESGCM_SHA256"
const sha256 = (b) => createHash("sha256").update(b).digest()
function hkdf(ck, ikm, n = 2) {
  const prk = createHmac("sha256", ck).update(ikm).digest()
  const out = []; let last = Buffer.alloc(0)
  for (let i = 1; i <= n; i++) {
    last = createHmac("sha256", prk).update(Buffer.concat([last, Buffer.from([i])])).digest()
    out.push(last)
  }
  return out
}
const x25519 = () => {
  const { publicKey, privateKey } = generateKeyPairSync("x25519")
  const der = publicKey.export({ type: "spki", format: "der" })
  return { privateKey, pub: Buffer.from(der.subarray(der.length - 32)) }
}
const dh = (privateKey, pub32) => diffieHellman({
  privateKey,
  publicKey: createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), pub32]), format: "der", type: "spki" }),
})
class Cipher {
  constructor(key) { this.key = key ?? null; this.n = 0 }
  enc(ad, plain) {
    if (this.key === null) return plain
    const nonce = Buffer.alloc(12); nonce.writeBigUInt64BE(BigInt(this.n++), 4)
    const c = createCipheriv("aes-256-gcm", this.key, nonce); c.setAAD(ad)
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
  }
  dec(ad, buf) {
    if (this.key === null) return buf
    const nonce = Buffer.alloc(12); nonce.writeBigUInt64BE(BigInt(this.n++), 4)
    const d = createDecipheriv("aes-256-gcm", this.key, nonce); d.setAAD(ad); d.setAuthTag(buf.subarray(buf.length - 16))
    return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()])
  }
}
class Symmetric {
  constructor() {
    this.ck = Buffer.alloc(32); Buffer.from(PROTOCOL).copy(this.ck)
    this.h = Buffer.from(this.ck); this.c = new Cipher(null); this.mixHash(Buffer.alloc(0))
  }
  mixHash(v) { this.h = sha256(Buffer.concat([this.h, v])) }
  mixKey(v) { const [ck, key] = hkdf(this.ck, v); this.ck = ck; this.c = new Cipher(key) }
  encryptHash(p) { const o = this.c.enc(this.h, p); this.mixHash(o); return o }
  decryptHash(c) { const o = this.c.dec(this.h, c); this.mixHash(c); return o }
  split() { const [a, b] = hkdf(this.ck, Buffer.alloc(0)); return [new Cipher(a), new Cipher(b)] }
}
export class NoiseXX {
  constructor() { this.s = new Symmetric(); this.clientNonce = randomBytes(32) }
  msg1() {
    this.e = x25519(); this.s.mixHash(this.e.pub)
    return Buffer.concat([this.e.pub, this.s.encryptHash(Buffer.concat([Buffer.from([0x0a, 0x20]), this.clientNonce]))])
  }
  readMsg2(m) {
    if (m.length < 96) throw new Error("short Noise message 2")
    this.re = m.subarray(0, 32); this.s.mixHash(this.re); this.s.mixKey(dh(this.e.privateKey, this.re))
    this.rs = this.s.decryptHash(m.subarray(32, 80)); this.s.mixKey(dh(this.e.privateKey, this.rs))
    return this.s.decryptHash(m.subarray(80))
  }
  msg3(payload = Buffer.alloc(0)) {
    this.st = x25519(); const encStatic = this.s.encryptHash(this.st.pub)
    this.s.mixKey(dh(this.st.privateKey, this.re))
    return Buffer.concat([encStatic, this.s.encryptHash(payload)])
  }
  split() { return this.s.split() }
}

// ---------- protobuf 编解码 ----------
const writeVarint = (n) => {
  const b = []; let v = BigInt(n)
  do { let x = Number(v & 0x7fn); v >>= 7n; if (v) x |= 0x80; b.push(x) } while (v)
  return Buffer.from(b)
}
const fieldVarint = (no, v) => Buffer.concat([writeVarint(no * 8), writeVarint(v)])
const fieldBytes = (no, buf) => Buffer.concat([writeVarint(no * 8 + 2), writeVarint(buf.length), buf])
const fieldStr = (no, s) => fieldBytes(no, Buffer.from(s, "utf8"))
function readVarint(buf, i) {
  let r = 0n, s = 0n
  for (;;) { const b = buf[i++]; r |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) break; s += 7n }
  return [r, i]
}
function parseFields(buf) {
  const out = []; let i = 0
  while (i < buf.length) {
    const [tag, i1] = readVarint(buf, i); i = i1
    const no = Number(tag >> 3n), wt = Number(tag & 7n)
    if (wt === 0) { const [v, i2] = readVarint(buf, i); i = i2; out.push([no, v]) }
    else if (wt === 2) { const [len, i2] = readVarint(buf, i); i = i2; const L = Number(len); out.push([no, buf.subarray(i, i + L)]); i += L }
    else if (wt === 5) { out.push([no, buf.subarray(i, i + 4)]); i += 4 }
    else if (wt === 1) { out.push([no, buf.subarray(i, i + 8)]); i += 8 }
    else throw new Error("unsupported wire type " + wt)
  }
  return out
}
const decodeHeader = (b) => Object.fromEntries(parseFields(b).map(([n, v]) => [n === 1 ? "key" : "value", v.toString()]))
function decodeApplicationResponse(buf) {
  const out = { headers: [], body: Buffer.alloc(0) }
  for (const [no, v] of parseFields(buf)) {
    if (no === 1) out.status = Number(v)
    else if (no === 2) out.headers.push(decodeHeader(v))
    else if (no === 3) out.body = v
    else if (no === 4) out.endBody = Number(v) === 1
  }
  return out
}
const decodeBodyChunk = (buf) => {
  const out = {}
  for (const [no, v] of parseFields(buf)) { if (no === 1) out.data = v; else if (no === 2) out.endBody = Number(v) === 1 }
  return out
}
function encodeFrame({ chunkId, chunkIndex, totalChunks, payload }) {
  const parts = []
  if (chunkId !== undefined) parts.push(fieldVarint(1, chunkId))
  if (chunkIndex !== undefined) parts.push(fieldVarint(2, chunkIndex))
  if (totalChunks !== undefined) parts.push(fieldVarint(3, totalChunks))
  if (payload !== undefined) parts.push(fieldBytes(4, payload))
  return Buffer.concat(parts)
}
function encodeServiceFrame({ streamId, kind, payload }) {
  return Buffer.concat([fieldVarint(1, streamId), fieldBytes(kind, payload)])
}
function encodeApplicationRequest({ verb, path, headers, body, endBody }) {
  const parts = [fieldStr(1, verb), fieldStr(2, path)]
  for (const h of headers) parts.push(fieldBytes(3, Buffer.concat([fieldStr(1, h.key), fieldStr(2, h.value)])))
  if (body && body.length) parts.push(fieldBytes(4, body))
  parts.push(fieldVarint(5, endBody ? 1 : 0))
  return Buffer.concat(parts)
}

// ---------- 连接 ----------
const APP_ID = "musegadget"
const MAX_PLAINTEXT_FRAME = 65489

export class MuseConnection {
  constructor({ vmId, vmAuthToken, wsUrl = "wss://hatch.metaaivm.com/v1/noise", proxy, nodeId, displayName = "Magpie" }) {
    this.vmId = vmId; this.vmAuthToken = vmAuthToken; this.wsUrl = wsUrl; this.proxy = proxy
    this.nodeId = nodeId ?? crypto.randomUUID()
    this.displayName = displayName
    this.ws = null; this.sendCipher = null; this.recvCipher = null
    this.nextStream = 1
    this.pendings = new Map()
    this.listeners = new Set()
    this.subStreamId = 0
    this.subBuffer = ""
    this.closed = false
    this.parts = new Map()
  }

  async connect(timeoutMs = 25000) {
    const q = new URLSearchParams({ vm_id: this.vmId, app_id: APP_ID })
    const wsOpts = { headers: { Authorization: "Bearer " + this.vmAuthToken } }
    if (this.proxy) wsOpts.proxy = this.proxy
    const ws = new WebSocket(this.wsUrl + "?" + q.toString(), wsOpts)
    this.ws = ws
    const toBuf = async (d) => {
      if (d instanceof ArrayBuffer) return Buffer.from(d)
      if (ArrayBuffer.isView(d)) return Buffer.from(d.buffer, d.byteOffset, d.byteLength)
      if (typeof d === "string") return Buffer.from(d)
      if (d && typeof d.arrayBuffer === "function") return Buffer.from(await d.arrayBuffer())
      return Buffer.from(d)
    }
    this._toBuf = toBuf
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("muse connect timeout")), timeoutMs)
      ws.onopen = () => { clearTimeout(t); resolve() }
      ws.onerror = () => { clearTimeout(t); reject(new Error("muse 网关连接失败（网络被阻断或 VM 未就绪）")) }
    })
    const noise = new NoiseXX()
    ws.send(noise.msg1())
    const msg2 = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("muse Noise 握手超时")), timeoutMs)
      ws.onmessage = async (ev) => { clearTimeout(t); try { resolve(await toBuf(ev.data)) } catch (e) { reject(e) } }
      ws.onclose = () => reject(new Error("muse WS 在握手时被关闭"))
    })
    noise.readMsg2(msg2)
    ws.send(noise.msg3())
    ;[this.sendCipher, this.recvCipher] = noise.split()
    ws.onmessage = async (ev) => { try { this._onMessage(await this._toBuf(ev.data)) } catch {} }
    ws.onclose = () => { this.closed = true }
    return this
  }

  _onMessage(data) {
    let plain
    try { plain = this.recvCipher.dec(Buffer.alloc(0), data) } catch { return }
    const nt = parseFields(plain)
    const chunkId = nt.find(([n]) => n === 1)?.[1]
    const idx = Number(nt.find(([n]) => n === 2)?.[1] ?? 0)
    const total = Number(nt.find(([n]) => n === 3)?.[1] ?? 1)
    const payload = nt.find(([n]) => n === 4)?.[1]
    if (!payload) return
    let assembled = payload
    if (total > 1) {
      const key = String(chunkId)
      let e = this.parts.get(key)
      if (!e) { e = { total, chunks: new Map() }; this.parts.set(key, e) }
      if (e.total !== total) { this.parts.delete(key); return }
      e.chunks.set(idx, payload)
      if (e.chunks.size !== total) return
      const bufs = []
      for (let i = 0; i < total; i++) bufs.push(e.chunks.get(i))
      this.parts.delete(key)
      assembled = Buffer.concat(bufs)
    }
    // ServiceResponse -> payload (ServiceFrame)
    let sfBuf
    try {
      const sr = parseFields(assembled)
      sfBuf = sr.find(([n]) => n === 1)?.[1]
    } catch { return }
    if (!sfBuf) return
    const sfl = parseFields(sfBuf)
    const streamId = Number(sfl.find(([n]) => n === 1)?.[1] ?? 0)
    const kf = sfl.find(([n]) => n !== 1); if (!kf) return
    const [kind, buf] = kf
    const p = this.pendings.get(streamId)
    if (kind === 5) {
      console.log("[proto] RESET stream=" + streamId)
      if (p) p.ended = true
    }
    if (kind === 3) {
      const r = decodeApplicationResponse(buf)
      if (p) { p.status = r.status; p.headers = r.headers; if (r.body?.length) p.body.push(r.body); if (r.endBody) p.ended = true }
      for (const fn of this.listeners) fn(streamId, { kind: "response", status: r.status })
    } else if (kind === 4) {
      const c = decodeBodyChunk(buf)
      if (c.data?.length) {
        if (p) p.body.push(c.data)
        // 控制流：u32 LE 长度前缀 + JSON（link.invoke 从这里进来）
        if (streamId === this.controlSid) {
          this.controlBuffer = Buffer.concat([this.controlBuffer, c.data])
          for (;;) {
            if (this.controlBuffer.length < 4) break
            const len = this.controlBuffer.readUInt32LE(0)
            if (!Number.isFinite(len) || len > 4 * 1024 * 1024) { this.controlBuffer = Buffer.alloc(0); break }
            if (this.controlBuffer.length < 4 + len) break
            const json = this.controlBuffer.subarray(4, 4 + len).toString("utf8")
            this.controlBuffer = this.controlBuffer.subarray(4 + len)
            let msg; try { msg = JSON.parse(json) } catch { continue }
            if (msg?.method === "link.invoke") this._handleInvoke(msg)
          }
        }
        // 订阅流按行解析 NDJSON
        if (streamId === this.subStreamId) {
          this.subBuffer += c.data.toString("utf8")
          let i
          while ((i = this.subBuffer.indexOf("\n")) >= 0) {
            const line = this.subBuffer.slice(0, i); this.subBuffer = this.subBuffer.slice(i + 1)
            if (!line.trim()) continue
            try {
              const o = JSON.parse(line)
              if (o && o.event) for (const fn of this.listeners) fn(streamId, { kind: "event", event: o })
            } catch {}
          }
        }
      }
      if (c.endBody) { if (p) p.ended = true }
    }
  }

  _sendFrame(serviceFrame) {
    const service = fieldBytes(2, serviceFrame)  // proto3: service=0 不编码
    const cid = Math.floor(Math.random() * 2 ** 50)
    const total = Math.max(1, Math.ceil(service.length / MAX_PLAINTEXT_FRAME))
    for (let i = 0; i < total; i++) {
      const part = service.subarray(i * MAX_PLAINTEXT_FRAME, (i + 1) * MAX_PLAINTEXT_FRAME)
      this.ws.send(this.sendCipher.enc(Buffer.alloc(0), encodeFrame({ chunkId: cid, chunkIndex: i, totalChunks: total, payload: part })))
    }
  }

  _sendReq(sid, method, path, body, { endBody = true, headers = {} } = {}) {
    const hdr = {
      "x-request-id": crypto.randomUUID(),
      "x-app-id": APP_ID,
      "Accept-Language": "en-US",
      "Accept-Encoding": "identity",
      ...headers,
    }
    if (body !== undefined) hdr["Content-Type"] = "application/json"
    const req = encodeApplicationRequest({
      verb: method, path, headers: Object.entries(hdr).map(([key, value]) => ({ key, value })),
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
      endBody,
    })
    this._sendFrame(encodeServiceFrame({ streamId: sid, kind: 2, payload: req }))
  }

  startRequest(method, path, body, opts) {
    const sid = this.nextStream++
    this.pendings.set(sid, { status: null, headers: [], body: [], ended: false })
    this._sendReq(sid, method, path, body, opts)
    return sid
  }

  /** 官方 Gadget 设备注册：开 control stream 并发送 link.register */
  async registerDevice({ commands = {}, onInvoke = null } = {}) {
    this.commands = commands || {}
    this.onInvoke = onInvoke
    this.controlBuffer = Buffer.alloc(0)
    const controlSid = this.nextStream++
    this.pendings.set(controlSid, { status: null, headers: [], body: [], ended: false })
    this._sendReq(controlSid, "POST", "/api/gadget/control", undefined, { endBody: false })
    await new Promise((r) => setTimeout(r, 300))
    const reg = {
      type: "req", id: this.nodeId, method: "link.register",
      params: {
        node_id: this.nodeId, display_name: this.displayName, platform: "linux",
        version: "1.0.0", device_family: "gadget", model_id: "muse-spark",
        metadata: { model_name: "Muse Spark" }, is_wakeup_supported: false, commands_v2: this.commands,
      },
    }
    const data = Buffer.from(JSON.stringify(reg))
    const len = Buffer.alloc(4); len.writeUInt32LE(data.length, 0)
    this._sendFrame(encodeServiceFrame({ streamId: controlSid, kind: 4, payload: Buffer.concat([fieldBytes(1, Buffer.concat([len, data]))]) }))
    this.controlSid = controlSid
    return controlSid
  }

  /** 把一条 JSON 作为控制流消息发回 VM（u32 LE 长度前缀） */
  _sendControl(obj) {
    if (!this.controlSid) return
    const data = Buffer.from(JSON.stringify(obj))
    const len = Buffer.alloc(4); len.writeUInt32LE(data.length, 0)
    this._sendFrame(encodeServiceFrame({ streamId: this.controlSid, kind: 4, payload: Buffer.concat([fieldBytes(1, Buffer.concat([len, data]))]) }))
  }

  /** Muse 调用我们注册的命令 */
  async _handleInvoke(msg) {
    const id = msg?.id
    const command = typeof msg?.command === "string" ? msg.command : ""
    const params = msg?.params && typeof msg.params === "object" ? msg.params : {}
    if (!id) return
    let result
    try {
      if (!command) result = { ok: false, error: "command must be a string" }
      else if (typeof this.onInvoke !== "function") result = { ok: false, error: "no handler for " + command }
      else result = await this.onInvoke(command, params, msg?.timeout_ms)
    } catch (e) {
      result = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
    }
    if (!result || typeof result !== "object") result = { ok: false, error: "handler returned no result" }
    for (const fn of this.listeners) { try { fn(this.controlSid, { kind: "invoke", command, params, result }) } catch {} }
    this._sendControl({ method: "link.result", id, ...result })
  }

  async subscribe(sessionId) {
    const sid = this.startRequest("POST", "/chat/subscribe", sessionId ? { session_id: sessionId } : {})
    this.subStreamId = sid
    const t0 = Date.now()
    while (Date.now() - t0 < 20000) {
      const p = this.pendings.get(sid)
      if (p?.status !== null) break
      await new Promise((r) => setTimeout(r, 50))
    }
    const p = this.pendings.get(sid)
    if (p?.status !== 200) throw new Error("chat.subscribe HTTP " + p?.status)
    return sid
  }

  async sendChat(text, { sessionId, timeoutMs = 180000, collectMedia = false, expectMedia = false, mediaGraceMs = 240000, images = [] } = {}) {
    const body = { message: text, output_modality: "text", device_id: this.nodeId }
    if (sessionId) body.session_id = sessionId
    // 参考图（官方 send_image 格式）：文本先，图片随后
    if (images && images.length) {
      const items = [{ type: "text", text: text }]
      for (const img of images) {
        if (!img || !img.data_base64) continue
        const it = { type: "image", mime_type: img.mime_type || "image/jpeg", data_base64: img.data_base64 }
        if (img.filename) it.filename = img.filename
        items.push(it)
      }
      body.items = items
    }
    let reply = ""
    const media = []
    let doneResolve
    const done = new Promise((r) => { doneResolve = r })
    const t = setTimeout(doneResolve, timeoutMs)
    // 媒体类回答：文字先完成（如"开始生成了...好了把原片发你"），视频随后才推
    // 所以等第一个 message_done 后仍要继续听 collectMedia 指定的 mediaGrace 时间
    let mediaTimer = null
    const off = () => { this.listeners.delete(onEv); if (mediaTimer) clearTimeout(mediaTimer) }
    const finishIfReady = () => {
      if (!collectMedia || !expectMedia || media.length) { doneResolve(); return }
      if (!mediaTimer) mediaTimer = setTimeout(doneResolve, mediaGraceMs)
    }
    const onEv = (sid, ev) => {
      if (ev.kind !== "event") return
      const o = ev.event
      if (o.event === "delta.text_append") reply += o.payload?.text ?? ""
      if (collectMedia && o.event === "delta.presentation") {
        for (const m of MuseConnection.extractMedia(o.payload)) {
          media.push(m)
          if (mediaTimer) { clearTimeout(mediaTimer); mediaTimer = null; doneResolve() }
        }
      }
      if (o.event === "delta.message_done") finishIfReady()
    }
    this.listeners.add(onEv)
    const sid = this.startRequest("POST", "/chat/stream", body)
    await done
    clearTimeout(t); off()
    const p = this.pendings.get(sid)
    // 去重
    const seen = new Set()
    const uniq = media.filter((m) => (seen.has(m.path) ? false : (seen.add(m.path), true)))
    return { text: reply, media: uniq, status: p?.status ?? 200, sessionId: p?.body ? safeJson(p.body)?.session_id : undefined }
  }

  /** 按协议 fs.read 分块读取工作区文件，返回 Buffer。path 不带前导 / */
  async fsRead(path, { chunk = 262144 } = {}) {
    let offset = 0
    const parts = []
    for (;;) {
      const sid = this.startRequest("POST", "/fs/read", { path, offset, len: chunk })
      const t0 = Date.now()
      await this._waitEnd(sid, 60000)
      const p = this.pendings.get(sid)
      const body = Buffer.concat(p?.body ?? []).toString("utf8")
      if (process.env.MUSE_DEBUG) console.log("[fsRead] offset=" + offset + " status=" + p?.status + " ended=" + p?.ended + " in " + (Date.now()-t0) + "ms bodyLen=" + body.length)
      if (p?.status !== 200) throw new Error("fs.read HTTP " + p?.status + " " + body.slice(0, 160))
      const j = JSON.parse(body)
      const r = j.result ?? j
      const b = Buffer.from(r.data_base64 ?? "", "base64")
      parts.push(b)
      if (Number.isFinite(r.offset) && Number(r.offset) !== offset && Number(r.offset) > offset) {
        offset = Number(r.offset)
      }
      offset += b.length
      if (r.eof) break
      if (!b.length) throw new Error("fs.read returned empty chunk before EOF")
      if (parts.length > 20000) throw new Error("fs.read too many chunks")
    }
    return Buffer.concat(parts)
  }

  async _waitEnd(sid, timeoutMs = 60000) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      const p = this.pendings.get(sid)
      if (p?.ended || (p?.status !== null && p?.ended)) return p
      await new Promise((r) => setTimeout(r, 50))
    }
    return this.pendings.get(sid)
  }

  /** 从 delta.presentation 事件里提取图片/视频资源 */
  static extractMedia(payload) {
    const out = []
    const visit = (v) => {
      if (!v || typeof v !== "object") return
      if (Array.isArray(v)) { v.forEach(visit); return }
      if (typeof v.path === "string" && /sandbox:\/\//.test(v.path) && (v.mime || /image|video|audio/.test(v.mime_type ?? ""))) {
        out.push({ kind: /^video\//.test(v.mime ?? v.mime_type ?? "") ? "video" : "image", path: v.path.replace(/^sandbox:\/\//, ""), mime: v.mime ?? v.mime_type, width: v.width, height: v.height })
      }
      for (const k of Object.keys(v)) { if (k !== "data" || typeof v[k] !== "string") visit(v[k]) }
    }
    visit(payload?.data ?? payload)
    return out
  }

  onEvent(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  close() { try { this.ws?.close() } catch {} this.closed = true }
}
function safeJson(chunks) { try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return undefined } }
