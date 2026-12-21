// Muse (muse.ai) Noise XX + WebSocket 协议层（纯 Node，无依赖）
// 参考协议：Noise_XX_25519_AESGCM_SHA256（msg1 带 32 字节 client nonce 的 protobuf 字段）
import { createHash, createHmac, randomBytes, createCipheriv, createDecipheriv, createPublicKey, generateKeyPairSync, diffieHellman } from "node:crypto"

const PROTOCOL = "Noise_XX_25519_AESGCM_SHA256"
const sha256 = (b) => createHash("sha256").update(b).digest()

function hkdf(ck, ikm, n = 2) {
  const prk = createHmac("sha256", ck).update(ikm).digest()
  const out = []
  let last = Buffer.alloc(0)
  for (let i = 1; i <= n; i++) {
    last = createHmac("sha256", prk).update(Buffer.concat([last, Buffer.from([i])])).digest()
    out.push(last)
  }
  return out
}

function x25519() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519")
  const der = publicKey.export({ type: "spki", format: "der" })
  return { privateKey, pub: Buffer.from(der.subarray(der.length - 32)) }
}

function dh(privateKey, pub32) {
  const spki = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), pub32])
  const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" })
  return diffieHellman({ privateKey, publicKey })
}

class Cipher {
  constructor(key) { this.key = key ?? null; this.n = 0 }
  enc(ad, plain) {
    if (this.key === null) return plain
    const nonce = Buffer.alloc(12)
    nonce.writeBigUInt64BE(BigInt(this.n), 4)
    this.n += 1
    const c = createCipheriv("aes-256-gcm", this.key, nonce)
    c.setAAD(ad)
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
  }
  dec(ad, buf) {
    if (this.key === null) return buf
    const nonce = Buffer.alloc(12)
    nonce.writeBigUInt64BE(BigInt(this.n), 4)
    this.n += 1
    const tag = buf.subarray(buf.length - 16)
    const body = buf.subarray(0, buf.length - 16)
    const d = createDecipheriv("aes-256-gcm", this.key, nonce)
    d.setAAD(ad)
    d.setAuthTag(tag)
    return Buffer.concat([d.update(body), d.final()])
  }
}

class Symmetric {
  constructor() {
    this.ck = Buffer.alloc(32)
    Buffer.from(PROTOCOL).copy(this.ck)
    this.h = Buffer.from(this.ck)
    this.c = new Cipher(null)
    this.mixHash(Buffer.alloc(0))
  }
  mixHash(v) { this.h = sha256(Buffer.concat([this.h, v])) }
  mixKey(v) { const [ck, key] = hkdf(this.ck, v); this.ck = ck; this.c = new Cipher(key) }
  encryptHash(plain) { const o = this.c.enc(this.h, plain); this.mixHash(o); return o }
  decryptHash(cipher) { const o = this.c.dec(this.h, cipher); this.mixHash(cipher); return o }
  split() { const [a, b] = hkdf(this.ck, Buffer.alloc(0)); return [new Cipher(a), new Cipher(b)] }
}

export class NoiseXX {
  constructor() {
    this.s = new Symmetric()
    this.clientNonce = randomBytes(32)
  }
  msg1() {
    this.e = x25519()
    this.s.mixHash(this.e.pub)
    const payload = Buffer.concat([Buffer.from([0x0a, 0x20]), this.clientNonce])
    return Buffer.concat([this.e.pub, this.s.encryptHash(payload)])
  }
  readMsg2(message) {
    if (message.length < 96) throw new Error("short Noise message 2")
    this.re = message.subarray(0, 32)
    this.s.mixHash(this.re)
    this.s.mixKey(dh(this.e.privateKey, this.re))
    this.rs = this.s.decryptHash(message.subarray(32, 80))
    this.s.mixKey(dh(this.e.privateKey, this.rs))
    return this.s.decryptHash(message.subarray(80))
  }
  msg3(payload = Buffer.alloc(0)) {
    this.st = x25519()
    const encStatic = this.s.encryptHash(this.st.pub)
    this.s.mixKey(dh(this.st.privateKey, this.re))
    return Buffer.concat([encStatic, this.s.encryptHash(payload)])
  }
  split() { return this.s.split() }
}
