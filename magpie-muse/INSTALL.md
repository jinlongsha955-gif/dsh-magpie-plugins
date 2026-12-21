# magpie-muse 安装与维护手册

给**以后接手这个插件的 AI** 看的。装完插件不等于能用，**外面的配置必须照本文件做完**。

---

## 0. 一句话

这个插件把 Meta Muse（免费 hatch 协议）接进 Magpie，并把它包装成 DSH 可用的模型提供方。
**没订阅也能干活**：Muse 通过"设备命令"（`link.invoke` / `link.result`）反过来调用本机能力。

---

## 1. 文件清单（都在本目录内，自包含）

| 文件 | 作用 |
|---|---|
| `index.mjs` | 插件入口。模型表、路由、账号池、6 条 `magpie.*` 设备命令 |
| `src/proto.mjs` | Noise XX over WebSocket；`registerDevice()` 注册命令；解析控制流里的 `link.invoke`，回 `link.result`；`sendChat` / `fsRead` / `extractMedia` |
| `src/noise.mjs` | Noise XX 握手实现 |
| `src/phone.mjs` | 手机桥客户端（MCP over unix abstract socket） |
| `src/meta.mjs` | Meta Model API（要 key）：`chatWithTools`、设备码登录、工具名别名（`client_` 前缀，避开 Meta 内置 42 个工具名）、回复还原 |
| `package.json` | 插件描述（`type: module`，无依赖） |

**同步规则**：源在 `~/.config/magpie/magpie-muse/`，注册目录在 `~/.config/magpie/plugin-work/magpie-muse/`。
改完必须两边一致（`cp` 过去），否则重启后跑的是旧代码。

---

## 2. 安装步骤

```bash
# 1) 复制到注册目录
cp -r ~/.config/magpie/magpie-muse/. ~/.config/magpie/plugin-work/magpie-muse/

# 2) 重启 Magpie（必须用固定 webKey，否则浏览器要重新登录）
KEY=$(python3 -c "import json;print(json.load(open('/root/.dsh/.xdpool/magpie-auto.json'))['webKey'])")
pkill -f 'magpie web --addr 127.0.0.1:3430'
cd ~/.config/magpie && nohup env MAGPIE_WEB_KEY="$KEY" NO_PROXY='127.0.0.1,localhost,::1' \
  /usr/local/bin/magpie web --addr 127.0.0.1:3430 --no-open > /tmp/magpie-web.log 2>&1 &

# 3) 验证网关
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3425/v1/models   # 期望 200
```

---

## 3. 外部配置（必需，插件自己无法完成）

### 3.1 登录 Muse 账号 → `~/.config/magpie/plugin-auth.json`

Magpie 统一管凭据。每个账号一个键：

- `muse` —— **默认账号**（必须是有设备命令权限的号）
- `muse#<name>` —— 额外账号池

键下字段：`type` / `refresh` / `access` / `expires` / `accountId` / `metadata`。
**不要打印 token**，只检查键名和 email。

**重要坑（实测）**：三个号里，`qyjirponq1` 和 `yjn3914idf` 能看见设备命令，
默认号 `Jinlongsha955@gmail.com`（Muse Free）**看不到 `magpie.*` 命令**——注册回执一样，
但 Muse 会说"没有这个工具"。所以默认 `muse` 必须指向能用的号。
保留原号为独立键 `muse#jinlongsha955` 以便切回。

### 3.2 手机桥 → `/var/lib/dsh-app/phone/bridge.json`

DSH App 每次启动重写，插件只读，别去改。字段：`abstract`（unix abstract socket 名）、`tcpPort`、`token`。
插件连法见 `src/phone.mjs`：`net.connect({path: "\0" + abstract})` → 发一行 `{dshPhone:1, token}` → 说 MCP（JSON-RPC 每行一条）。
可用工具 17 个：`screen` `tap` `type` `key` `open` `apps` `intent` `scroll` `collect` `run` `notify` `clipboard` `android_shell` `diagnostics` `calendar_list` `tap_xy` `handoff`。

**已知限制**：
- 桥声明 `parallelLimit: 1`；一个任务卡住时所有调用都超时，DSH 会报"屏幕正被另一个对话使用"。
  解法：用户去 App「设置 → 手机操控」关掉再开（或重启 App）；重启 Magpie 释放不掉这个锁。
- `tap`/`scroll`/`collect` 的必填参数已写在 `magpie.phone` 的描述里（`scroll` 要 `direction`，`collect` 要 `screen`+`list`）。
- 发送、删除、登录、验证码这类敏感动作由 App 要求用户确认，别绕过。

### 3.3 媒体生成服务 → `http://127.0.0.1:48733`（`magpie.image` 用）

服务在 `~/.dsh/profiles/web/node_modules/dsh-poolx/vendor/channel-pack/muse-serve/server.mjs`
（由 `dsh-poolx` 启动）。接口：`POST /generate {prompt, kind}` → `{jobId}`；`GET /job?jobId=…` → `{status, url, file}`。
没起就手动拉：`nohup /opt/node/bin/node <上面的 server.mjs> > /tmp/muse-serve.log 2>&1 &`。
端口可用环境变量 `MAGPIE_MUSE_SERVE` 覆盖（默认 `http://127.0.0.1:48733`；**不再是 3487**）。

### 3.4 视频冷却文件（可选）

`$DSH_HOME/dsh-go/plugins/local-muse-poster/video-cooldown.json`。
某账号视频生成失败 → 停用 7 天，到期自动恢复。删掉这个文件等于立刻解除所有冷却。

### 3.5 Meta Model API 工具调用（可选，要订阅）

`~/.config/magpie/magpie-muse/meta-key.json`（`readMetaAuth()` 读它）。
**没有 key 不影响使用**：带 `tools` 的请求会被忽略 tools、直接走 hatch 设备命令路径
（早期版本在这里直接返回 401，会表现为"Muse 一干活就报 AUTH 401"，**别改回去**）。
有 key 时走 `api.meta.ai/v1` 的官方 function calling。

---

## 4. 设备命令（免订阅的工具调用，核心机制）

`index.mjs` 里 `MUSE_COMMANDS` 声明了 6 条，Muse 通过 `link.invoke` 调用、我们用 `link.result` 回包：

| 命令 | 作用 |
|---|---|
| `magpie.time` | 时间 + 主机名 |
| `magpie.shell` | 在手机 Ubuntu 里跑 shell（默认 cwd `/root/workspace`，超时 30s 上限 120s，输出截断 24KB） |
| `magpie.phone` | 手机操控：`action` = 手机工具名，`args` = 它的参数 |
| `magpie.chat` | 调本机 Magpie 网关（`127.0.0.1:3425`）里的另一个模型 |
| `magpie.image` | 经 48733 生图，返回文件路径 |
| `magpie.fetch` | 从手机发 HTTP 请求 |

协议要点（`src/proto.mjs`）：`registerDevice({commands, onInvoke})` 把命令表塞进 `link.register` 的
`commands_v2`；控制流的消息是 **u32 LE 长度前缀 + JSON**（不是 NDJSON，订阅流才是 NDJSON）；
收到 `method === "link.invoke"` → 执行 → 发 `{method:"link.result", id, ok, payload}`。

**改命令描述时的注意**：Muse 会按描述里的参数名传参，必填参数必须写清楚，否则它会传错（例如 `scroll` 少了 `direction`）。

---

## 5. 已知问题 / 别踩的坑

1. **不要向 Muse 发送 DSH 的系统提示**。`runChat` 只把最近 8 条对话拼成 transcript（工具结果截断 600 字，总长 8000 字）。
   早期版本把整段 AGENTS.md 系统提示拼在用户消息前面，导致 Muse 复述"插件注入""工作绑定"——**已修，别改回去**。
2. **模型没有真模型名**：免费 hatch 协议里请求体只有 `{message, output_modality, device_id}`，选不了模型；
   Magpie 里的 `muse/Muse Spark`、`muse/Muse Image`、`muse/Muse Video` 是路由标签。
   真模型 id（`muse-spark-1.3` / `muse-wonder-1.0` / `muse-image-1.0` / `muse-code`）只在要订阅的 `api.meta.ai` 上有。
3. **视频**：文字先完成，视频在第二条消息的 `delta.presentation` 里推，需要 `expectMedia` 继续等；`fs.read` 单块 ≤512KB（1MB 会截断）。
4. **命令行别用 `pkill -f 'magpie web …'`**：容易把执行命令的 bash 自己也杀掉（返回 SIGTERM）。
   用 `ps -eo pid,cmd | awk '/^ *[0-9]+ \/usr\/local\/bin\/magpie web/{print $1}'` 拿 PID 再 kill。
5. **重启后要等 8–10 秒**再探端口，日志里出现 `magpie web on http://127.0.0.1:3430` 才算好。
6. **默认账号**必须是能看到设备命令的那个号，否则工具全部不可见（现象是"没有 magic 工具"，不是报错）。

---

## 6. 自检清单（装完照着验一遍）

```bash
# a) 网关活着
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3425/v1/models          # 200

# b) 带 tools 的请求不再 401（应返回模型回答）
curl -s -X POST http://127.0.0.1:3425/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"muse/Muse Spark","stream":false,"messages":[{"role":"user","content":"回一个字：好"}],
       "tools":[{"type":"function","function":{"name":"x","description":"x","parameters":{"type":"object","properties":{}}}}]}'

# c) 设备命令真的会调用到（Muse 应念出屏幕上的字，不能是编的）
curl -s -X POST http://127.0.0.1:3425/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"muse/Muse Spark","stream":false,"messages":[{"role":"user","content":"调用 magpie.phone，action=screen，念出屏幕上前三行原文"}]}'

# d) 手机桥可达
node --input-type=module -e "import {phoneTools} from './src/phone.mjs'; import {fileURLToPath} from 'url';
const t=await phoneTools(); console.log(t.length, t.map(x=>x.name).join(','))"

# e) 媒体服务活着
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:48733/health           # 200
```

| 症状 | 原因 | 处理 |
|---|---|---|
| `AUTH 401 工具调用需要 Meta Model API key` | 旧代码残留 | 确认注册目录是我们改过的版本 |
| Muse 说"没有 magpie.xxx 工具" | 默认账号无设备命令权限 | 把默认 `muse` 切到 qy/yjn |
| `screen` 超时 / "屏幕正被另一个对话使用" | 手机桥被卡住的任务占着 | 用户在 App 里关开手机操控 |
| `找不到 3487` | 旧端口 | 用 48733 或设 `MAGPIE_MUSE_SERVE` |
| Muse 复述系统提示、答非所问 | 又把 system 拼进 prompt | 见 §5.1 |

---

## 7. 验收过的能力（2026-12-21）

- 对话（多轮、不再带系统提示）
- 免订阅设备命令：`magpie.time`、`magpie.phone` 实测被调用；Muse 读出 QQ 屏幕原文、真的在 QQ 里给第一个私聊发了消息
- `magpie.chat`：Muse 调网关里另一个模型（marvis/deepseek）并转述回答 ✅
- 生图/生视频：代码路径已接，端口已修，尚未在新链路端到端验证
- `magpie.shell` / `magpie.fetch`：已注册，未端到端验证


---

## 8. 服务器网关（第二个供应商 server-gateway）

同一个包里有**第二个具名导出** `ServerGatewayPlugin`，Magpie 把它当成独立供应商标识为 `server-gateway`（名称「服务器网关」）。
在「智能体 → 模型」的供应商卡片里能看到它，登录一次后模型就可用。

### 模型 id 的含义

| 模型 id | 调度方式 |
|---|---|
| `server-gateway/local/muse/Muse Spark` | **单独调度**：只用本机 Magpie |
| `server-gateway/us/muse/Muse Spark` | **单独调度**：走美国服务器（nginx /muse/ → relay → ssh 隧道 → 手机 3425） |
| `server-gateway/<服务器>/auto` | 该服务器用它 models 里的**第一个模型** |
| `server-gateway/auto` | **统一调度**：跨服务器按 priority 升序逐个试，第一个成功的返回 |

### 必须做的配置（两处）

1. `~/.config/magpie/plugin-auth.json` 加一条账号（否则插件列表里 `signedIn:false`，供应商卡片不出现）：
```json
"server-gateway": { "type": "api", "access": "local", "refresh": "local",
                    "expires": 1, "accountId": "local", "metadata": { "serverId": "local" } }
```
也可在 UI 里「注册服务器（选 id）」填 `local` / `us` / `altare` / `new:新id=url`。
2. `~/.config/magpie/magpie-muse/servers.json`（首次运行自动生成，含 local / us / altare）。字段：
`id,label,kind,url,ssh,sshPort,models[],priority,token|relayTokenFile,health`。
**token 不要写死**，用 `relayTokenFile` 指向一个文件（如 `/tmp/muse-relay-token`）。

### 经由网关的 SSE 要求（踩过）

Magpie 以 **stream:true** 发请求给插件，插件必须回 SSE（`data: {...}\n\n` + `data: [DONE]`）。
回普通 JSON 会得到 502 `did not stream: unexpected reply`。

### 设备命令 magpie.server（Muse 可调用）

`action`: `list` / `probe` / `chat` / `schedule`（policy: best|all）/ `ssh` / `add` / `remove`。
实测：`probe` 返回 local 可用 / us 可用 / altare 不可用；`schedule` 返回「调度」。

### 服务器现状

- `local` 本机 Magpie 3425 ✅
- `us` 47.251.250.201 nginx 8080 `/muse/` → relay(18080, token) → ssh -R 15000 → 手机 3425 ✅
- `altare` 185.207.8.47:25060 SSH 握手被踢（`kex_exchange_identification`），探测失败 ❌
