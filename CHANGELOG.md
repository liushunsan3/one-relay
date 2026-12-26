# 更新日志（CHANGELOG）

本文件记录 One-Relay 的重要变更，最新在前。更详细的设计说明见 [docs/DESIGN.md](docs/DESIGN.md)。

## 2026-12-26

### 三次复查：response_format 旁路泄漏、strict 误设 true、output 顺序、total_tokens

- **① Anthropic→Responses 泄漏 `response_format`（实测 400）**：`anthropicRequestToChat` 把 `output_config.format` 映射成 `response_format`（给 Chat 用的），但 `sanitizeResponsesBody` 开头也调它，导致 `response_format` 跟着进了 Responses 上游（100 站 `400 Unsupported parameter: response_format`）。修法：`sanitizeResponsesBody` 的 Anthropic 分支同样剥 `CHAT_ONLY_FIELDS`（`text.format` 已单独生成，不依赖它）。
- **② `strict` 默认被写成 true**：`strict: x !== false` 在客户端未写时给了 `true`，而 `strict:true` 要求 schema 带 `additionalProperties:false` + 全属性 `required`，多数客户端 schema 不满足 → 上游 400。改为 `strict === true`（只透传客户端明确写的 true）。
- **③ `output_index` 与 `output` 数组顺序错位**：工具先于文本到达时，事件里 `[0]=function_call [1]=message`，而 `completed.output` 固定先 message 后 function_call。改为按 `outputIndex` 排序。
- **④ `total_tokens` 恒为 0**：上游 Chat 流常只发 `prompt_tokens/completion_tokens`，`u.total_tokens || 0` 得到 0。改为 `u.total_tokens || (input + output)`。
- 测试：单测 **289 通过**（新增 4 条）、集成 **64 通过**。

### 二次复查：补齐 6 处字段映射缺口

- **`parallel_tool_calls` 三处映射**：`sanitizeBody` 白名单补 `parallel_tool_calls`（Chat→Chat、Responses→Chat 不再丢）；`anthropicRequestToChat` 与 `sanitizeResponsesBody` 把 Anthropic 的 `tool_choice.disable_parallel_tool_use: true` 映射为 `parallel_tool_calls: false`；`CHAT_ONLY_FIELDS` 移除 `parallel_tool_calls`（Responses 客户端 → Responses 站不再误剥）。
- **结构化输出映射**：`anthropicRequestToChat` 把 `output_config.format` 映射为 Chat `response_format`；`sanitizeResponsesBody` 把 Chat `response_format` 与 Anthropic `output_config.format` 映射为 Responses `text.format`（`json_schema` / `json_object`）。
- **`type:"message"` 缺 role 的 input item**：按 user 处理，不再被丢弃。
- 测试：单测 **285 通过**（新增 9 条）、集成 **64 通过**。

### 审计修复：Responses 桥断流挂死、completed 空内容、tool_result 顺序等 8 处

- **#1 断流挂死**：Responses 客户端 → Chat 上游，上游中途 `destroy()` 走 `close` 不走 `end`，`transformChatToResponses` 只监听 `end` → 客户端永久挂住。补 `stream.on('close')` 收尾 + `stream.on('error')` 发 error 帧并关闭。
- **#2 completed 内容为空**：`transformChatToResponses` 的 `finalize` 把 message item 的 text 写死 `''`、`response.completed.response.output` 写死 `[]`。改为累积真实文本/工具调用，`output_item.done` 与 `response.completed.output` 都带完整内容；`finish_reason=length` 时 `status=incomplete` + `incomplete_details.reason=max_output_tokens`。
- **#3 id 不一致**：`response.created` 与 `response.completed` 各自生成 id → 统一为同一个 `respId`。
- **#4 tool_result 图片打断 tool 顺序**：一条 user 消息里多个 tool_result、其中一个带图时，图片 user 消息插在 tool 之间。改为先推完所有 `role:"tool"`，图片统一放到最后一条 user 消息。
- **#5 H2 兜底被工具增量误判**：`sawDelta` 文本/工具共用 → 拆成 `sawTextDelta` / `sawToolDelta`，只发工具增量时文本仍从 `response.completed.output` 兜底。
- **#6 developer/system 角色被丢**：`responsesInputToChat` 只认 user/assistant → 补 system/developer → system。
- **#7 reasoning.effort / text.format 被丢**：`responsesInputToChat` 补 `reasoning.effort`→`reasoning_effort`（夹到 low/medium/high）、`text.format`→`response_format`。
- **#8 function_call_output.output 数组被 JSON.stringify**：改为数组拼纯文本。
- **#9 死代码**：删 `chatToolState`、`reqStart`。
- **#10 其他协议客户端夹带 Anthropic 字段**：`sanitizeResponsesBody` 的 Anthropic 字段剥离不再限定 `clientProtocol === 'anthropic'`（100 站实测 `400 Unsupported parameter: output_config`）。
- 测试：单测 **276 通过**（新增 9 条）、集成 **64 通过**（新增 5 条：断流不挂死、completed/output_item 有内容且 id 一致、length→incomplete、H2 工具增量下文本不丢）。

### Phase 2：补齐 Responses 客户端 → Chat 上游链路 + 兜底修复

- **B9** Responses 客户端（`/v1/responses`）→ Chat 上游：新增 `responsesInputToChat`（input 字符串/数组、`instructions`→system、`function_call`/`function_call_output` 历史、扁平工具定义→Chat function、`max_output_tokens`→`max_tokens`）与非流式 `chatCompletionToResponses`、流式 `transformChatToResponses`（`response.created` → `output_item.added` → `output_text.delta` / `function_call_arguments.delta` → `output_item.done` → `response.completed`；路径改写为 `/v1/chat/completions`）。
- **H7** `previous_response_id` 无法映射全量历史 → 明确 400。
- **H2** Responses 上游只发 `response.completed`（带完整 output）不发增量 delta 时，从 `response.output` 兜底解析文本/工具调用/reasoning。
- **B8** Chat 客户端 → Responses 站：新增 `CHAT_ONLY_FIELDS`（`response_format`/`presence_penalty`/`seed`/`logprobs`…），不再泄漏给 Responses 上游。
- 测试：单测 **267 通过**（新增 CHAT_ONLY_FIELDS 4 条）、集成 **59 通过**（原「Chat-only 拒绝 Responses」断言替换为 B9 全链路 5 条：流式/非流式/工具/多轮 history/previous_response_id 400）。

### Phase 1：协议转换层抽离为 protocol.js + 诊断基础设施

- 新建 **protocol.js**（纯函数、零依赖、无 I/O）：把 `sanitizeBody / sanitizeResponsesBody / anthropicRequestToChat / anthropicMessagesToChatMessages / chatMessagesToResponsesInput / createSseParser / anthropicMessageFromChat / anthropicError / responsesUsageToAnthropic / fixMessage / fixTool / estimateAnthropicTokens / parseResponsesUsageFromTail / isValidCompletion` 等全部迁入，`router.js` 改为 `require('./protocol')`。
- **请求级追踪**：每个 `/v1/*` 请求生成 `req_<6位hex>`，响应头返回 `X-Request-Id`；日志行统一带 `[req_…]`；`traceId` 取客户端 `traceparent` 或随机生成。
- **客户端识别 `classifyClient`**：按 `User-Agent` / `X-Claude-Code-Session-Id` / `X-Client-Name` / Origin 判定为 `claude-cli`（带版本与 sessionId）、`claude-desktop`、`zcode`、`openai-sdk`、`curl`、`postman`、`python-requests`、`okhttp`、`browser`、`anthropic-format-client`、`unknown`；UA 截断 100 字符，不抛错。
- **调用详情**：`reqHistory` 条目新增 `id / traceId / client / clientProtocol / upstreamProtocol / realModel / ttft / upstreamMs / turns / codeSource / upstreamCode / finish / convert{in,out,stripped,tools,toolRenamed,systemBlocks} / error / perTokenMs / inTok / outTok / cachedTok`。
- 面板「最近请求」新增「客户端」列（`Claude Code 2.1.346 · sess_xxx` 这类展示）；失败条目 hover 显示 error。
- 打包/测试脚手架同步：`make-release.ps1` 文件清单、pre-commit 语法检查、`tests/integration.js` fixture 复制、`tests/run-tests.js` 合并 protocol.js 源码供 extractFn。
- 测试：单测 **263 通过**（新增 `classify-client` 13 条）、集成 **55 通过**（新增 X-Request-Id + 调用详情 2 条）。真实冒烟：模拟 Claude Code 头请求 → 200，`X-Request-Id: req_522326`，历史记录含 client/session/turns/convert/ttft/upstreamMs。

### Phase 0：协议转换线上 bug 修复（Anthropic ↔ Chat / Responses）

- **B1** Chat→Anthropic 流式：`ev.usage` 命中就 `return`，同 chunk 的 `choices`（内容/`finish_reason`）被吞。改为先提 usage 再继续处理 choices。
- **H1** 产出过 tool_call 时 `stop_reason` 一律 `tool_use`（不少站 `tool_calls` 仍返回 `finish_reason=stop`，否则 Claude Code 不执行工具）。非流式 `anthropicMessageFromChat` 同步修。
- **B2/B3** Anthropic 专属字段剥离：`ANTHROPIC_ONLY_FIELDS` 补 `safeguards/diagnostics/inference_geo/speed/user_profile_id/workspace_id`；Responses 分支同样剥离（此前会原样透传给 gtp/100 导致 400 风险）；新增「未识别字段（仅名字）」日志。
- **B4** `tool_result`：保留 `is_error` 标记；带图片块的结果不再丢（转成后续 user 消息的 `image_url`）。
- **H4** `tool_result` + text 混在一条 user 消息时：先输出 `role:"tool"` 消息，文本合并到后续 user 消息（满足 Chat 的 tool 消息必须紧跟 `tool_calls` 要求）。
- **H3** 用量换算不重复计费：`input_tokens = prompt_tokens - cached_tokens`（下限 0），缓存单列 `cache_read_input_tokens`。流式/非流式一致。
- **B6** `max_tokens:0`（Anthropic 预热缓存语义）转 1，不再被改成 8192；>32768 不再静默截断。
- **B7** 支持 Claude Code 新版 `thinking:{"type":"adaptive"}` + `output_config.effort`：→ Responses `reasoning.effort`（low..max），→ Chat `reasoning_effort`（夹到 low/medium/high）。
- 测试：单测 **250 通过**、集成 **53 通过**（新增 3 条：usage+choices 同 chunk、finish_reason=stop 仍判 tool_use、Responses 站剥离 Anthropic 字段）。
- 真实冒烟：Claude Code 全字段请求 → 代理 → 魔搭2 返回 200 SSE。gtp/100 46s 响应头超时（站点本身慢，非字段问题）。

## 2026-12-24

### `/v1/messages/count_tokens` 改为本地估算，不再转发上游

- 现象：Claude 客户端每次统计上下文 token 都会发 `POST /v1/messages/count_tokens`（一开大项目成批发）。旧代码只认精确的 `/v1/messages`，该路径落进默认分支：
  - Chat 站：`upstreamPath = reqPath` 原样转发到 `api-inference.modelscope.cn/v1/messages/count_tokens`（不存在的路径）→ 19 个并发全 422/503，还把好站失败计数推高。
  - Responses 站：被改写成 `/v1/responses` → **每次数 token 变成一次完整生成**（44KB/134KB 输入真发上去），45s 响应头超时成片 502，把站点推到 5xx 熔断冷却 3 分钟。
- 修复：入口识别 `^/v1/(messages|input_messages)/count_tokens$`，用 `estimateAnthropicTokens()` 本地估算后直接返回 `{"input_tokens": N}`，零上游调用。口径：CJK/全角 ≈1 token/字，其余 ≈4 字符/token，工具定义按 JSON 文本计，图片/文档给固定份量，另加每条消息 4 token + 8 基础开销。该请求不计入客户端请求统计，也不进「最近请求」历史。
- 测试：新增 `count-tokens-estimate` 单测组（空文本/中英混排/工具/大 tool_result）+ 1 条集成断言（本地返回 200 且 mock 上游零命中）。全套 **236 项单元 + 50 项集成**通过。
- 实测：重启后 `POST /v1/messages/count_tokens` → `200 / 1.9ms / {"input_tokens":115}`，日志 `📊 /v1/messages/count_tokens 本地估算 input_tokens≈115（不转发上游）`，之后无上游分派行。

### 故障转移分级：瞬时故障先同站重试，请求体错误不再换站

- 现象：站还没死就已经跳走。旧逻辑对 `400/401/402/403/404/429/5xx` 一律换站，且每个站只有一次机会；一次 socket hang up、一次上游偶发 502 都会立刻跳到下一个站。
- 修复：
  - 新增 `classifyFailure(statusCode, body)`：`429/401/402/403/404` → 换站；`5xx` → **同站重试**；`400/413/422` 等请求体类错误 → **不换站**直接回客户端（换站只会把同一个错误重放一遍），仅当响应体含 `model not found / does not support / unavailable` 等关键词时才换站。
  - 新增 `classifyNetworkError(err)`：`ENOTFOUND/ECONNREFUSED`、45s 响应头超时 → 换站；`ECONNRESET/socket hang up/ETIMEDOUT` → 同站重试。
  - 请求循环由 `for (const cand of sendable)` 改为候选队列 `stationQueue`：瞬时故障把同一站 `unshift` 回队首重试（`SAME_STATION_RETRY_MAX=1`，间隔 1s），用尽才换站。
  - 瞬时故障重试成功 → 不计失败（`markProviderSuccess` 清零）；重试用尽才 `markProviderFailed` / `markProvider5xx`。避免一次抖动把健康站隔离 5 分钟、把「模型×站」摘除 10 分钟。
- 测试：新增 `failure-class` 单测组（18 条断言）+ 2 条集成断言（哨兵 `FLAKY_503` 先 503 后 200，验证同站重试成功且不计站点失败）。全套 **227 项单元 + 49 项集成**通过；重启后 `/v1/models` 200、Anthropic `/v1/messages` 带工具请求 200（`tool_use` 正常返回）。
- 未做（后续可选）：同站重试对已在生成中的流不生效（字节已发出，无法重放）；换站后静默期/粘性路由仍未实现。

## 2026-12-20

### 修复「限流停用(0点恢复)」从未真正生效

- 现象：429 累计 2 次提醒后日志出现 `限流停用 <站名> 写入失败: 配置必须是非空数组`，站点实际未被停用，面板也从不显示「限流停用(0点恢复)」标签。12-13 起每次触发都如此。
- 根因：`suspendProviderForQuota(name, list)` 里把读到的数组存成 `src`，写盘却仍用参数 `list`（`writeProviders(list)`）；`markProvider429` 调用时只传站名，`list` 为 `undefined`，被 `validateProviders` 拒绝。
- 修复：改为 `writeProviders(src)`。
- 测试：新增 `quota-suspend-write` 组（不传 list 参数时停用真正落盘、`disabledBy:'quota'`、`quotaSuspendedAt`、`.bak` 备份、幂等、显式 list 参数同样落盘）。全套 208 项通过；平滑重启后 `/v1/models` 200、12 个模型。

## 2026-12-18

### 请求历史增加「输出速度」列

- 「最近请求」表新增 **速度** 列，显示每条上游尝试的 TPS（如 `42.1 t/s`），鼠标悬浮可看该次输出 token 数；失败/上游未返回 usage 的条目显示 `—`。
- 口径与 Token 悬浮窗（`turn-stats`）一致：流式 = 输出 token ÷（首 token → 结束），不含首 token 前的等待与思考；非流式没有独立首 token 时刻，= 输出 token ÷ 总耗时。
- 后端：`recordAttempt(..., extra)` 新增可选 `{out, tps}` 写入 `reqHistory`；流式抽出 `streamSpeed(endAt)` 供记录与 `recordTurn` 共用，避免两处口径漂移；非流式用响应 `usage.completion_tokens` 现算。
- 兼容：历史文件里的旧条目没有 `tps` 字段，面板显示 `—`，无需迁移。

## 2026-12-14

### 安全边界、流健康与管理面板加固

- `bindLan=true` 时仅将 `/v1/*` 暴露给局域网；管理页面和 `/admin/*` 仍校验 loopback TCP 来源、Host、Origin/Referer 协议/主机/端口，并拒绝 userinfo。
- `/v1/*` 对声明长度与 chunked 请求均按字节限制 20 MiB；请求诊断不输出 prompt，429 日志只记录响应字节数。
- Provider/settings 启动和热加载统一验证；provider 状态构造后原子替换，删除站点清理关联健康/探活/限流状态；失败保留旧运行态。探活间隔受 Node timer 上限约束。
- SSE 健康计数按终态更新：completed 记成功、failed/异常断流记失败、显式 incomplete 中性处理；客户端取消不影响 provider 健康、评分或失败统计；每次 failover 发送重新原子预占速率窗口。
- 面板动态角色/action 白名单与文本转义；异步探测/保存通过 modal generation 防止旧回调写入新弹窗。Provider 改名按原名称合并、拒绝冲突并同步迁移 priority。
- Supervisor 只接受 HTTP 200 且符合 `/v1/models` JSON 契约的有限响应为健康，并避免旧进程的延迟探测误杀新进程；维护脚本精确匹配项目脚本路径、停止失败即中止、回滚验证备份哈希与 API 健康。
- `make-release.ps1` 支持项目外临时输出目录验证、先预检后删除目标；被忽略的 `sync-github.cjs` 补用户目录 gh 路径和敏感检查，不运行也不入库。
- 验证：`node tests/run-tests.js` **198 项单元/配置断言 + 47 项 mock HTTP 集成检查通过**；JS 语法与 PowerShell AST 检查通过。维护/回滚脚本与同步工具未执行；未调用真实 Provider、未启动/停止真实服务、未推送。

### Windows 看护与发布脚本安全修整

- 看护进程保存并取消待执行的重启 timer；已有 router 进程时不重复启动，子进程命令行使用当前项目的 router.js 完整路径。
- 重启、切换、回滚脚本按当前项目脚本路径筛选进程；切换验收读取当前 API Key。回滚只接受同级 `router-proxy-backup-20260816/router.js`，先检查备份存在且非空，恢复后通过 `/v1/models` 健康检查才报告成功。
- `start-hidden.vbs` 从 `%USERPROFILE%\\nodejs\\node.exe` 查找用户级 Node.js。
- 发布包构建先检查全部依赖和白名单文件中的疑似凭证，再只清理 `dist/one-relay`；预检失败时保留现有发布目录。
- 本地忽略的 `sync-github.cjs` 使用 `__dirname` 和 PATH 中的 `gh`；开始网络同步前拒绝敏感路径、符号链接及疑似凭证，不纳入仓库。

### 支持只跑 Responses 协议的站（如 gtp / jarvisai.to 的 gpt-6.3-astra）

> 背景：`jarvisai.to` 明确只接受 Codex 用的 Responses 接口（`/v1/responses` + `wire_api="responses"`），且**强制流式**；打 `/v1/chat/completions` 直接 404 `unsupported_endpoint`，非流式则 400 `stream_required`。此前该模型经代理完全不可用。

**问题根因（两个，第二个是关键）**：
1. 代理只会转发 `/v1/chat/completions` → 调 gpt-6.3-astra 一律 404。
2. **请求体被按 Chat 白名单重写**：客户端发 `/v1/responses` 时，`sanitizeBody` 把 `input`/`store`/`include`/`reasoning`/`max_output_tokens` 全部当"多余字段"丢掉，发给上游只剩 93B 空壳 → 上游只能回 400。日志里表现为 `⚠️被丢弃字段: input,store,include,reasoning,max_output_tokens`。

**改动**：
- **provider 新增 `"api": "responses"` 标记**（`loadProviders` 读到 `config.api`）：配了它的站一律按 Responses 协议转发，与客户端走哪个入口无关。
- **新增 `sanitizeResponsesBody`**：与 Chat 白名单相反——先原样复制全部字段，只改写必须改的（模型名、stream 强制 true、reasoning effort）。`effort:"none"/"minimal"` 会被 gpt-6.3-astra 拒绝 → 统一映射 `low`；合法值仅 `low/medium/high/xhigh/max`。
- **Chat ↔ Responses 垫片（最小组件，用户选 A 案）**：
  - 输入：Chat 的 `messages` → `input`；`system` 提到首条；`max_tokens/max_completion_tokens` → `max_output_tokens`；OpenAI `{type:function,function:{…}}` 工具拍平成 Responses 扁平工具。
  - **工具链双向转换**：`assistant.tool_calls` → `{type:"function_call",call_id,name,arguments}` 项；`role:"tool"` → `{type:"function_call_output",call_id,output}` 项。**不做这层的话多轮工具调用第二轮会被上游当普通文字**（实测上游不报错但也不当工具结果）。
  - 输出：`response.output_text.delta` → `choices[].delta.content`；`response.reasoning_summary_text.delta` → `reasoning_content`；`response.function_call_arguments.delta` → `tool_calls` 分片（`finish_reason:"tool_calls"`）；`response.completed` 收尾 + usage。
  - Chat 客户端发 `stream:false` 时（上游仍强制流式）→ 把事件聚合成一个标准 `chat.completion` JSON 返回，不再吐 SSE。
  - 客户端本来就发 `/v1/responses` → **一个字节不改原样透传**。
- **反向提示**：Chat-only 站收到 `/v1/responses` 时不再无谓重试，直接 400 讲清 `站 X 只支持 Chat Completions`。
- **usage 归一**：`parseResponsesUsageFromTail` 把 `input_tokens/output_tokens/cached_tokens` 转成 Chat 口径，悬浮窗 TTFT/TPS 与统计表照常工作。

**实测**（本机，gtp 站）：
| 入口 | 结果 |
|---|---|
| `/v1/responses` + stream | 200 透传，`OK` |
| `/v1/chat/completions` + stream | 200，转成 chat chunk，`OK` |
| `/v1/chat/completions` + 非流式 | 200，聚合 JSON + usage |
| Chat + tools | `finish_reason:"tool_calls"`，参数分片完整 |
| 工具回填第二轮 | 模型正确读取 `22C sunny` 并作答 |
| Chat-only 站收到 `/v1/responses` | 400 明确提示（不再硬打） |

- 测试 **99 → 117 项全绿**（新增 `responses-sanitize` 组：字段透传/effort 映射/Chat 转 input/tool 拍平/tool 链转换/usage 归一）。
- 踩坑留档：改这块时把 `let finalized/upstreamDone` 一并删了 → 运行时 `finalized is not defined`、流被掐断（curl `HTTP=000`）。**改代码块前后要核对该块的变量声明是否被连带删掉**。
- `providers.json` 不含在仓库内（含明文 key，已 gitignore）；Responses 站可在 provider 管理界面选协议，示例配置默认标注 `"api":"chat"`。

### Claude Code 兼容与 HTTP 路由集成验收

- Provider 管理界面可选择 `Chat Completions` 或 `Responses`，表格与 AI 配置提案显示协议；后端拒绝未知 `api` 值，避免拼错后静默回退。
- `/v1/messages` 增加 Anthropic Messages 适配：接受 `x-api-key` 或 Bearer；转换 system、工具定义、`tool_use` / `tool_result` 历史；Chat 与 Responses 上游都可返回 Anthropic Messages JSON 或 SSE 事件流。
- Responses SSE 解析器按字节增量处理跨 chunk、CRLF 与 UTF-8 字符边界；`response.failed` 和 `response.incomplete` 映射为明确的失败或截断状态。原生 Responses/Chat 透传流发生上游错误或提前关闭时，会发送协议错误帧并结束响应，避免客户端无限等待。
- 修复 Anthropic 非流式请求误发 SSE 片段后又尝试写 JSON 的问题；Chat 上游转 Anthropic 会等待 `[DONE]` 后再结束，确保收齐晚到的 usage 块。未预期的路由异常现在结束客户端响应并返回协议对应的 500 错误。
- Anthropic 文本/图片混合块按原顺序转换；base64/URL 文件映射为 Responses `input_file`，文本文件映射为文本块。Chat-only provider 不会接收不支持的文件块，无法识别的文档来源返回明确 400。
- 新增本地 mock 上游 HTTP 集成测试，并接入 `tests/run-tests.js` 与 pre-commit hook。验收结果：**141 项单元断言 + 27 项 HTTP 集成断言全部通过**，覆盖 Responses 原生流/聚合/断流、Chat 流/非流/断流、工具往返、Claude 流/非流/工具/usage/多模态、鉴权、错误和 Chat-only provider 的协议拒绝。
- 本机重启后以 `gpt-6.3-astra` 实测：Responses 流式 200 + `response.completed`；Chat 流式/非流式均 200；强制 `lookup` 工具调用后回填工具结果，第二轮返回正确答复。Anthropic `/v1/messages` 以 `x-api-key` 实测流式与非流式均 200，分别返回完整 SSE 收尾与 `type: message` JSON。

## 2026-12-05

### 429 停用改为全站统一（不再看 429 文案分类）
> 背景：原逻辑只有「完全匹配不到任何限流关键词」的 429 才当额度类去停用。实际魔搭的 429 原文是 `too many requests` → 命中 `too many request` → 被判成速率类 → 只冷却、永不停用。用户要的是「限流停用对所有站生效」。

- **统一规则**：连续 5 次 429 提醒 → 当天累计 2 次提醒 → 停用（`disabledBy:'quota'`）→ **当晚 0 点恢复**。所有站一视同仁，不再区分厂家。
- **唯一豁免**：该站配了 `rps`/`rpm` 且当前正在 429 冷却中 → 这条 429 不计入提醒/停用计数（说明是自家节流刚生效，上游本就在配额内；否则配了节流的站反而更容易被误停）。
- 429 文案分类（rps/rpm/其它）现在**只用于提示文案与冷却时长**，不影响是否停用。
- `suspendProviderForQuota` 去掉多余的 `async`，签名改为 `(name, list?)`，可复用调用方已读到的 provider 列表。
- 测试：更新 429 组用例（新增「配节流站不停用」「魔搭式 too many requests 同样停用」两组断言），**88 项全过**。

### Provider 管理站点顺序可手动调整（拖拽 + ↑↓）
- **列表按 `settings.priority` 展示**：原来表里始终按 `providers.json` 原始顺序排，调优先级只改数字列；现在**显示顺序 = 优先级顺序**，调什么看到的就是什么。
- **拖拽排序**：每行行首新增抓手列 `⠿`，行可拖动；拖动时显示插入位横线，松手即落盘。
- **↑↓ 按钮**：改为按当前显示位置移动一位（原来按下标算，遇到未入优先级的站会错位），移完整表落盘。
- 统一走 `saveOrder()`：乐观更新本地缓存立即重绘，再异步 `PUT /admin/api/settings`；失败回滚。
- 顺带修复：旧 ↑↓ 逻辑会把站重复追加进 `priority`（实测出现 amd-1/amd/书生/五美元 各两次）。
- 前端「优先级」列与新增的「序」列都显示行内实际序号（原来未入优先级的站显示 `-`）。

## 2026-10-06

### 从回滚点摘回 7 项非粘性修复（commit af304fc，冒烟通过）
> 背景：回滚粘性路由时硬退到 `6c3088e`，把同批提交里的独立修复也一并退掉了。以下 7 项与粘性无关，已单独摘回（粘性路由仍保持移除状态）。

- **`keepAlive: false` + `HEAD_TIMEOUT` 45s 响应头绝对超时**：上游静默关连接后复用僵尸 socket / "接受连接但慢慢滴数据"的假活站会导致请求挂死（实测曾挂 120s）。冒烟实测：amd 的 MiMo 挂住时，45s 被强制断开并正常归因换站。
- **15s 评分定时重算**：评分原是事件驱动，而「限速已满/429冷却/5xx冷却」是时间驱动状态——窗口滑过后无请求触发重算 → 评分卡低、站被永久垫底（商汤实测停在 1 分）。
- **`summarizeStats` 聚合累加 `cached`**：「最近7天/全部」的缓存命中列恒为 0（原始日桶有值却被聚合吞掉）。修后实测 amd 67%。
- **429 不计失败计数**：限流不是站故障，不该累计进 5 分钟隔离计数（防稳定但配额小的站被误隔离）。
- **status 返回 `cacheHitRate`** + 总览页显示「缓存命中(今日)」。
- **统计表 token 格式化**（`785652` → `78.6万`）+ 新增**命中率列**；「最近请求」时间**跨天补日期**（不同日期记录曾被误读成同一天）。

### 修「面板里把限速设 0 保存不了」（commit bd2dd9c）
- 现象：Provider 编辑弹窗把 RPS/RPM 改成 0 或清空后保存，值仍是原来的（商汤一直卡在 4/1，解除不掉）。
- 根因：**前端 `delete item.rps` 删字段 + 后端 `PUT /admin/api/providers` 用 `{...old, ...np}` 合并** → `np` 缺字段时 `old` 里的旧限速值被原样保留，保存等于没改。
- 修复：前端改为**显式传 `0`**（`item.rps = rpsVal > 0 ? rpsVal : 0`）覆盖旧值；后端 `loadProviders` 本就把 `0` 当"不限速"，无需改后端。实测：设 0 保存 → 服务立即 `rps=0/rpm=0`；改回 4/1 → 也正常。
- ⚠️ **通用教训**：凡"前端删字段想取消某个可选配置"，遇到后端 `{...old, ...np}` 保留未知字段的合并方式，**删字段无效，必须显式传空值 / 0 / false**。

## 2026-09-22

### 分钟级限速节流（rpm）+ 两个真 bug 修复
- **实测确认**：商汤 `deepseek-v4-flash` 配额是 **1 RPM**（每分钟 1 次）——第 1 个请求 200、同一分钟第 2 个 429、跨分钟后恢复 200。
- **新增 `rpm` 字段**：`providers.json` 每站可选配 `"rpm": N`（每分钟请求上限），与已有的 `rps`（每秒）组成**双窗口节流**，两个限制取最严。商汤/商汤1 配 `rpm: 1`。
- **修复节流漏洞（关键）**：原实现只在排序时把满站"垫底"但不排除，请求循环仍会依次尝试列表里所有站 → 满站照样被打、互相 429。现改为：**循环前过滤掉已达限速上限的站**；若所有候选都满，**快速返回 429 明确提示**（`所有站均已达限速上限 [商汤(1/分)…]`）而不是硬打制造一串 429。
- **修复 `findProviders` 大小写 bug（重要）**：匹配忽略大小写，但转发用的是**请求的原始（小写）名**而非**站配置里的真实名字**。amd 的 `DeepSeek-V4-Flash` 严格区分大小写 → 小写转发被判 404 `Model not available`（此前 amd 一直失败的真因）。现改为转发**配置里的原始模型名**。
- **前端**：Provider 页「限速」列显示 `当前/上限`（每秒、每分钟各一段）；编辑弹窗支持同时设置 rps/rpm；status 接口新增 `rpm`/`rpmNow`。
- **端到端验证**：并发 6 个 `deepseek-v4-flash` → **6/6 全成功、零 429**，日志显示精确分流（商汤 1 + 商汤1 1 + amd 4，各自遵守限速）。
- 测试增至 **86 项**（新增 findProviders 大小写/别名转发断言防回归）。

### 商汤限流真相：两层限制（RPS + RPM/TPM）
- **第二层限制被发现**：除 RPS(4/秒) 外，`deepseek-v4-pro` 撞的是 **RPM/TPM（每分钟配额）**——响应体 `{"message":"inference exceeds tpm/rpm limit","type":"rate_limit_error","code":"429005"}`。这解释了「间隔 4~10 秒也 429」（分钟级配额而非秒级）且 body 不含 rps 被判成"额度用尽"。
- **429 分类扩展**：`tpm|rpm|per minute` 也归入速率类（**不停用**，避免误伤），但冷却时长按类型区分——RPS → 2 秒；RPM/TPM → 60 秒。
- **日志增强**：429 时记录响应体摘要（区分 rps/rpm/额度全靠它，此前只记判定结果，出问题只能靠猜）。
- **模型清理**：商汤 9 个模型逐个实测 → `sensenova-u1-fast`(404)、`sensenova-u1.5-lite`(404)、`deepseek-v4.1-flash`(403) 客观不可用已从配置移除；保留 6 个（deepseek-v4-flash / glm-5.2 / sensenova-6.8-flash-lite / deepseek-v4-pro / kimi-k3 / deepseek-flash）。
- ⚠️ **`deepseek-v4-pro` 配额已耗尽**：实测等待 90 秒仍 429，说明不是每分钟恢复而是更长窗口（小时/日级）用尽——非代码问题，需等商汤配额恢复或改用其他模型。

### 商汤 RPS 限速适配（实测驱动）
- **实测结论**：商汤 `token.sensenova.cn` 的限流是 **RPS（每秒请求数）**，阈值约 **4/秒/账号**（响应体 `{"error":{"message":"rps exhausted"}}`）。实测并发 4 全过、5 临界、6 几乎全 429；串行 120 次/分钟反而不触发——证明不是 RPM/TPM。
- **429 分类型处理**（修复「频繁请求被踢」）：
  - 速率类（`rps`/`rate limit`）→ **秒级冷却 2 秒**，绝不停用（RPS 是秒级窗口，下一秒即恢复）
  - 额度类（quota/余额）→ 保留原有「累计提醒 2 次 → 停用 → 每晚 0 点恢复」
  - 评分新增两项惩罚：`429冷却`、`RPS已满`
- **RPS 节流**：`providers.json` 每站可配可选 `"rps": N`（0/不填=不限）。维护每秒请求窗口，达上限的站在候选排序中**实时垫底**（不排除、保留兜底），发送前计入窗口。
- **面板可见**：Provider 页新增「RPS上限」列，显示 `当前秒已发/上限`（429 冷却中带 ⏳ 标记）；编辑弹窗新增 RPS 输入框（留空=不限）；status 接口新增 `rps`/`rpsNow`/`cooling429` 字段。
- **商汤/商汤1 配 `rps: 4`**。端到端验证：并发 8 个请求商汤独有模型 → **8/8 全成功**（686ms），日志显示精确 **4+4 分派**到两个账号（各等于其 RPS 上限），零 429。对比修复前并发 6 即出 429。

### 英伟达站实测不可用（已删除）
- `integrate.api.nvidia.com`：key 正常（`GET /models` 376ms 返回 82 个模型），但 chat 极慢/不可用——`deepseek-v4.1-flash` 首字节 **22~47 秒**（且正文空），`kimi-k3`/`glm-5.3`/`glm-5.3-flash` 全部 **ECONNRESET**（单测也失败，排除并发因素）。根因：NIM 免费层推理排队严重。因会撞路由 30s 上游超时拖垮请求，用户已删除该站。

## 2026-09-10

### 修复 AI 助手「不好用」两大根因（commit b26eee8）
- **思考吞掉正文**：助手模型 `glm-5.3-flash` 是深度思考型，reasoning 占约 87% 输出，且助手请求 payload 从未设 `max_tokens`（用上游默认小值）→ 思考耗光 token、正文（JSON 工具块 / 配置提案）被截断 → 解析失败 →「加站老是错」。
  - 助手 payload（流式 + 记忆巩固非流式）加 `max_tokens: 8192`。
- **助手不知道路由代理状态**：`configSummary` 只列站名/地址/模型；已增强为每站带「探活通不通 / 停用原因（踢出·限流·手动）/ 评分」+ 阵容总览。
- 按「不关思考、拆开识别」实现：
  - 前端 `streamAssistant` 分开收集 `delta.reasoning_content`（兼容 `reasoning` 字段）与 `delta.content`。
  - 思考折叠成「💭 思考过程」，不混入正文；正文单独用于解析工具块/提案。
  - 后端回传上游时剥离 `reasoning` 字段只传 `role+content`（防 strict 中转站报 UNKNOWN_FIELD）。

### 面板实时化（commit 9ad285b / 1b9ecb8）
- **轮询 → SSE 服务端推送**：后端新增 `/admin/api/events`（event-stream + 250ms 事件合并），4 处埋点（请求/探活/settings 热加载/providers 热加载）；前端 EventSource 监听即时刷新，轮询降为 15s 兜底。
- **优先级 ↑↓ 卡顿 → 乐观更新**：拆纯渲染函数，本地立即换序重绘 + 后台异步提交。

### Provider 页刷新修复（commit f62c730）
- Provider 管理页此前无自动刷新（只切 tab 渲染一次）；纳入 5s 轮询 → 改由 SSE 驱动。
- 「全部探活」按钮从硬等 6s 改轮询 busy 直到完成。

## 2026-08-28

### 工程化补齐
- **测试套件** `tests/run-tests.js`：76 项断言，零依赖，从源码提取纯函数 + mock 注入（`node tests/run-tests.js`）。
- **pre-commit 钩子**：三文件 `node --check` + 跑测试，不通过阻止提交。
- **架构文档** `docs/DESIGN.md`：总览图 / 请求生命周期 / 评分公式 / 故障转移矩阵 / 三层健康防护+断网保护 / 流式 / AI 助手 / 看护自启 / 安全模型 / 数据文件。

## 2026-08-27

### 本机断网误判站挂 — 三重防护（commit 2f596f1）
- 业务请求成功即时纠偏探活快照为「通」；探活结果超 45 分钟不采信惩罚；批量探测 ≥80% 站同时失败判定「本机网络故障」，全员不计连败、不自动踢，只托盘通知。

### 开机自启修复（commit f10d70e）
- 启动项 `路由代理自启.vbs` 原指向已删除的桌面 bat → 重写指到项目 `start-hidden.vbs`。
- `start-hidden.vbs` 加 `%USERPROFILE%\nodejs\node.exe` 候选（防 PATH 首位的第三方 node 失效导致自启静默失败）。

### 开源同步（GitHub `liushunsan3/one-relay`）
- 脱敏清理后被要求"注意脱敏"；因 `git push` 到 github.com:443 被墙，改用 Git Data API 原子提交（脚本 `sync-github.cjs`，本地工具不入库）。

## 2026-08-25

### 路由核心 bug 修复与健壮性
- `shouldFailover`：5xx 一律换站（修裸 502/503 死磕不换站的 bug）。
- 5xx 熔断：连续 3 次 5xx 冷却 3 分钟、评分垫底；上游超时 60s → 30s。
- 429 限流：连续 5 次提醒；当天累计 2 次自动停用（`disabledBy:'quota'`），每晚 0 点自动恢复。
- 局域网访问开关（`bindLan`）：监听 `127.0.0.1` ↔ `0.0.0.0` 运行时热切换（串行化防并发 listen 竞态）；自定义 API Key 密码。
- AI 助手：工具块/记忆块解析健壮化（平衡括号扫描）、支持一轮多工具、长期记忆近似去重、别名映射被禁用的 bug 修复。