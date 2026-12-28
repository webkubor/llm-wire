<h1 align="center">llm-wire</h1>

<p align="center"><a href="README.md">English</a> / <strong>简体中文</strong></p>

<p align="center">在 <b>OpenAI Chat Completions</b>、<b>OpenAI Responses</b>、<b>Anthropic Messages</b> 三种协议之间转换，要么原样带过去，要么告诉你丢了什么。<br>包含跟语言无关的参数兼容矩阵、一致性用例集，以及一份零依赖的 TypeScript 参考实现。</p>

<p align="center"><a href="https://llm-wire.webkubor.online"><b>在浏览器里试一试</b></a></p>

---

几乎所有 LLM 网关、代理、路由都要在这三种接口之间转换，做法也几乎一样：认识的字段映射过去，不认识的直接扔掉。`n: 2` 变成一个回答，JSON schema 变成自由文本，`seed`、`logit_bias`、工具结果里的截图、托管的联网搜索工具，全没了，返回的还是 `200 OK`。

llm-wire 反过来：**一个值要么带着同样的含义过去，要么被报出来。**

## 三种协议，六个方向

这里的协议，就是调用大模型接口时的 JSON 格式约定：字段叫什么、怎么嵌套、流式怎么推。

| llm-wire 里的名字 | 接口 | 地址 | 区别 |
|---|---|---|---|
| `chat` | OpenAI Chat Completions | `/v1/chat/completions` | 对话放在 `messages` 里，系统提示词也是其中一条；很多第三方模型兼容这套格式 |
| `responses` | OpenAI Responses | `/v1/responses` | 对话放在 `input` 里，系统提示词可单独放 `instructions`，服务端能保存对话 |
| `messages` | Anthropic Messages | `/v1/messages` | 系统提示词单独放 `system`，`max_tokens` 必填 |

两两互转，每一对都有来回两个方向，3 对 × 2 = 6 个：

```mermaid
flowchart LR
  C["chat"] <--> R["responses"]
  R <--> M["messages"]
  M <--> C
```

`chat → responses` · `responses → chat` · `chat → messages` · `messages → chat` · `responses → messages` · `messages → responses`

来回分开算，因为丢的东西不一样：`n: 2` 在 `chat → messages` 时会丢；反过来，Messages 本来就没有 `n`，谈不上丢。

一次调用通常会用到一来一回两个方向。比如你的程序说 Chat，模型说 Messages：

```mermaid
sequenceDiagram
  participant A as 你的程序（chat）
  participant W as llm-wire
  participant U as Claude（messages）
  A->>W: 请求，chat 格式
  W->>U: 请求，messages 格式
  U->>W: 返回，messages 格式
  W->>A: 返回，chat 格式
```

llm-wire 只转换内容并报出丢失，HTTP 请求由你的网关来发。

## 转换时会报什么

```console
$ llm-wire convert --from chat --to messages request.json
≈ reasoning         reasoning_effort  effort "high" mapped to a 24576-token thinking budget
✗ n                 n                 Messages returns one candidate; 2 were requested
✗ response_format   response_format   json_schema output is not enforced on Messages in this version
…
$ llm-wire convert --from chat --to messages --strict-hard request.json; echo $?
2
```

## 三层，按需取用

| 层 | 是什么 | 给谁用 |
|---|---|---|
| [`spec/params.yaml`](spec/params.yaml) → [兼容矩阵](docs/matrix.md) | 60 个参数 × 6 个转换方向：原样带过去、换字段、近似、丢弃、补默认值，每格写明原因 | 用任何语言写网关的人；在几种接口之间做选择的人 |
| [`fixtures/`](fixtures) | 一致性用例：输入这个请求体，应输出这个请求体和这些丢失记录，纯 JSON | Go、Python、Rust 写的网关，拿去跑自己的转换器 |
| `llm-wire`（npm） | 零依赖 TypeScript 参考实现加命令行 | Node 写的网关、代理、agent，以及在终端里排查 |

## 常见转换器做错、它做对的地方

- **不认识的字段会被报出来**，不会被悄悄忽略。厂商新加的参数，上线当天就会以 `unknown:<字段>` 出现。
- **用量统一口径。** Anthropic 的 `input_tokens` 不含缓存读写，OpenAI 的含。直接当成对方的字段转发，缓存多的请求会差出十倍以上的计费。详见 [docs/usage.md](docs/usage.md)。
- **目标协议的限制当场处理，不往上游甩。** Anthropic 不允许思考加强制调用工具、思考时改 temperature、思考预算不小于 max_tokens。llm-wire 输出合法请求并报出放弃了什么，而不是生成一个必然 400 的请求。
- **隐私默认值不翻转。** Responses 默认保存对话，Chat 和 Messages 不保存。转成 Responses 时显式写 `store: false` 并报出来。
- **流式出错不装成功。** 流没等到结束事件（`[DONE]`、`response.completed`、`message_stop`）就断了，或者中途来了错误事件，都会报出来，并按目标协议的错误方式发给客户端，不会当成正常结束。Chat 交错发来的并行工具调用转成 Responses 或 Messages 时，每个调用的 id、名字、参数各归各的。详见 [docs/streaming.md](docs/streaming.md)。
- **严格模式**：任何丢失都抛错，或者只对[硬参数](docs/hard-params.md)抛错，也就是丢了会悄悄改变结果的那些（`n`、结构化输出、工具、附件、会话状态）。

## 用法

```ts
import { convertRequest, convertResponse, HARD_PARAMS, lossHeader } from 'llm-wire'

// model 写实际要调的 Claude 型号，它不接受的参数会自动去掉；不写 strict，丢参数就只报告、不抛错
const req = convertRequest(body, { from: 'chat', to: 'messages', model: 'claude-opus-5-6', strict: HARD_PARAMS })
res.setHeader('X-LLM-Wire-Dropped', lossHeader(req.losses))
const out = convertResponse(await callAnthropic(req.body), { from: 'messages', to: 'chat' })
```

流式响应用 `createStreamConverter({ from, to })`，逐个事件 `push`，上游断开时调 `end()`。`committed` 表示内容已经发给客户端、不能再切换上游；`usage`、`finish`、`truncated`、`losses` 在结束后可读。命令行加 `--stream`。

命令行、用例格式和路线图见[英文 README](README.md)。

## 范围

包含：三种协议的请求体、非流式响应和流式响应（SSE）；函数工具和工具往返；图片；结构化输出；思考；用量；结束原因。

不包含：HTTP、密钥、路由、重试、计费。这些依赖服务端状态，属于网关本身。

路线图：v0.2 流式转换（已发布）；v0.3 Gemini 和文件、音频输入；v0.4 本地代理（让 Claude Code 接 OpenAI 兼容模型、Codex 接 Anthropic 模型）；v0.5 网关体检，用用例集当黑盒探针，报告任意网关丢了什么。

觉得矩阵里哪一格不对，开 issue 附上厂商文档链接，规范以文档为准。

## 许可

MIT
