/**
 * One-Relay 零依赖单元与 HTTP 集成测试套件（node tests/run-tests.js）
 *
 * 策略：router.js 是常驻服务（require 会 listen），单元测试从源码提取纯函数注入 mock 上下文；
 * 末尾另起临时代理与 mock 上游，覆盖实际路由、流式和客户端协议响应。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// 协议转换函数已迁到 protocol.js（纯函数模块）；合并两份源码供 extractFn 查找（router.js 里已无重复定义）
const routerSrc = fs.readFileSync(path.join(ROOT, 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'protocol.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const supervisorSrc = fs.readFileSync(path.join(ROOT, 'supervisor.js'), 'utf8');
const escapeHtmlStart = appSrc.indexOf('function escapeHtml(');
const escapeHtmlEnd = appSrc.indexOf('\nfunction fmtTime', escapeHtmlStart);
if (escapeHtmlStart < 0 || escapeHtmlEnd < 0) throw new Error('escapeHtml source block not found');
const escapeHtmlSrc = appSrc.slice(escapeHtmlStart, escapeHtmlEnd);
const actionLabelsStart = appSrc.indexOf('const PROPOSAL_ACTION_LABELS =');
const actionLabelsEnd = appSrc.indexOf('\n});', actionLabelsStart);
if (actionLabelsStart < 0 || actionLabelsEnd < 0) throw new Error('proposal action labels source block not found');
const actionLabelsSrc = appSrc.slice(actionLabelsStart, actionLabelsEnd + 3);

// ---------- 提取工具 ----------
function extractFn(src, name) {
  const marker = 'function ' + name + '(';
  const i = src.indexOf(marker);
  if (i < 0) throw new Error('函数未找到(可能已被改名/删除): ' + name);
  // 字符串感知的平衡扫描：跳过 ' " ` 字面量（函数体里常有 '{' '}' 字符比较，如 scanJsonObjects）
  let depth = 0, started = false, inStr = null, esc = false;
  for (let k = src.indexOf('{', i); k < src.length; k++) {
    const ch = src[k];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') { depth--; if (started && depth === 0) return src.slice(i, k + 1); }
  }
  throw new Error('函数大括号不平衡: ' + name);
}
function extractConsts(src, prefix) {
  const re = new RegExp('(?:const|let) ' + prefix + '[A-Za-z0-9_]*\\s*=[^;\\n]+;', 'g');
  const m = src.match(re);
  if (!m || !m.length) throw new Error('常量未找到: ' + prefix + '*');
  return m.join('\n');
}

// ---------- 断言工具 ----------
let passed = 0, failed = 0;
const failures = [];
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; }
  else { failed++; failures.push(`${label}\n    期望: ${e}\n    实际: ${a}`); }
}
function ok(cond, label) { if (cond) passed++; else { failed++; failures.push(label); } }

function runGroup(name, code) {
  try { eval(code); }
  catch (e) { failed++; failures.push(`[组 ${name}] 执行异常: ${e.message}`); }
}

// ================================================================
// 组1：故障转移决策 shouldFailover / isModelLevelError / isValidCompletion
// ================================================================
runGroup('failover', `
  ${extractFn(routerSrc, 'shouldFailover')}
  ${extractFn(routerSrc, 'isModelLevelError')}
  ${extractFn(routerSrc, 'isValidCompletion')}

  // 5xx 一律换站（修「裸503死磕」的核心回归点）
  eq(shouldFailover(503, ''), true, '503裸响应应换站');
  eq(shouldFailover(502, ''), true, '502裸响应应换站');
  eq(shouldFailover(500, ''), true, '500裸响应应换站');
  // 4xx 明细
  eq(shouldFailover(429, ''), true, '429应换站');
  eq(shouldFailover(404, ''), true, '404应换站');
  eq(shouldFailover(401, ''), true, '401应换站');
  eq(shouldFailover(402, ''), true, '402应换站');
  eq(shouldFailover(403, ''), true, '403应换站');
  eq(shouldFailover(424, ''), true, '424应换站');
  eq(shouldFailover(400, 'hello'), true, '400应换站');
  // 200 干净响应不换；带 quota 关键词换
  eq(shouldFailover(200, '{"choices":[{}]}'), false, '200正常不换站');
  eq(shouldFailover(200, 'quota exceeded'), true, '200带quota关键词换站');
  eq(shouldFailover(200, '余额不足'), true, '200带余额关键词换站');

  // 模型级错误：站活着但该模型不可用
  eq(isModelLevelError(404, '', true), true, '404算模型级错误');
  eq(isModelLevelError(200, '', false), true, '200空响应算模型级错误');
  eq(isModelLevelError(200, '', true), false, '200正常不算模型级错误');
  eq(isModelLevelError(503, 'service temporarily unavailable', false), true, '503+暂时不可用算模型级');
  eq(isModelLevelError(503, '', false), false, '503裸不算模型级(是站级)');

  // 空响应判定
  eq(isValidCompletion('{"choices":null}'), false, 'choices:null 无效');
  eq(isValidCompletion('{"choices":[]}'), false, 'choices:[] 无效');
  eq(isValidCompletion('{"choices":[{"message":{"content":"hi"}}]}'), true, '正常choices有效');
  eq(isValidCompletion(''), false, '空body无效');
`);

// ================================================================
// 组1b：失败分类（决定 同站重试 / 换站 / 原样返回客户端）
//      治「站还没死就已经跳下一个站」：瞬时 5xx 先同站重试，请求体类错误不换站
// ================================================================
runGroup('failure-class', `
  ${extractConsts(routerSrc, 'FAILOVER_HINT')}
  ${extractFn(routerSrc, 'classifyFailure')}
  ${extractFn(routerSrc, 'classifyNetworkError')}

  // 换站类：别的站确实可能有救
  eq(classifyFailure(429, 'rps exhausted'), 'failover', '429限流换站');
  eq(classifyFailure(401, ''), 'failover', '401鉴权换站');
  eq(classifyFailure(402, 'insufficient balance'), 'failover', '402余额换站');
  eq(classifyFailure(403, 'forbidden'), 'failover', '403封禁换站');
  eq(classifyFailure(404, 'model not found'), 'failover', '404换站');

  // 瞬时类：先同站重试
  eq(classifyFailure(502, ''), 'retry', '裸502先同站重试');
  eq(classifyFailure(503, 'service unavailable'), 'retry', '503先同站重试');
  eq(classifyFailure(500, 'internal error'), 'retry', '500先同站重试');

  // 客户端类：换站只会重放同一个错误
  eq(classifyFailure(400, 'context_length_exceeded'), 'client', '上下文超长不换站');
  eq(classifyFailure(400, 'invalid request body'), 'client', '请求体非法不换站');
  eq(classifyFailure(413, ''), 'client', '413不换站');
  eq(classifyFailure(422, 'bad schema'), 'client', '422不换站');

  // 400 带「换站也许有救」的关键词仍换站
  eq(classifyFailure(400, 'unknown model foo'), 'failover', '400模型不存在→换站');
  eq(classifyFailure(400, 'does not support image input'), 'failover', '400能力不支持→换站');

  // 网络错误分类
  eq(classifyNetworkError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND x' }), 'failover', 'DNS解析失败换站');
  eq(classifyNetworkError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }), 'failover', '连接被拒换站');
  eq(classifyNetworkError({ message: '响应头超时' }), 'failover', '45s头超时换站');
  eq(classifyNetworkError({ code: 'ECONNRESET', message: 'socket hang up' }), 'retry', 'ECONNRESET同站重试');
  eq(classifyNetworkError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }), 'retry', 'ETIMEDOUT同站重试');
`);

// ================================================================
// 组1c：count_tokens 本地估算（该端点绝不转发上游）
// ================================================================
runGroup('count-tokens-estimate', `
  ${extractFn(routerSrc, 'estimateTokensFromText')}
  ${extractFn(routerSrc, 'estimateAnthropicTokens')}

  eq(estimateTokensFromText(''), 0, '空文本0');
  eq(estimateTokensFromText('abcdefgh'), 2, '英文8字符≈2token');
  eq(estimateTokensFromText('中文四个字'), 5, 'CJK按字数计');
  eq(estimateTokensFromText('中文abcd'), 3, '中英混排分别计');

  const est = estimateAnthropicTokens({
    model: 'x',
    system: '系统提示',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    tools: [{ name: 't', input_schema: { type: 'object' } }],
  });
  ok(Number.isInteger(est), '估算返回整数');
  ok(est > 10, '估算包含 system/messages/tools');
  ok(estimateAnthropicTokens(null) === 0, '空 payload 返回 0');
  ok(estimateAnthropicTokens({ messages: [] }) > 0, '空消息也有基础开销');
  // 长 tool_result 必须计入（否则上下文占用被严重低估）
  const bigResult = 'x'.repeat(4000);
  ok(estimateAnthropicTokens({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: bigResult }] }] }) > 900, '大 tool_result 被计入');
`);

// ================================================================
// 组1d：客户端识别 classifyClient（Phase 1 诊断）
// ================================================================
runGroup('classify-client', `
  ${extractFn(routerSrc, 'classifyClient')}

  eq(classifyClient({ 'user-agent': 'claude-cli/2.1.346 (external)' }, '/v1/messages').name, 'claude-cli', 'Claude Code CLI 识别');
  eq(classifyClient({ 'user-agent': 'claude-cli/2.1.346 (external)' }, '/v1/messages').version, '2.1.346', 'Claude Code 版本');
  eq(classifyClient({ 'user-agent': 'claude-cli/2.1.346', 'x-claude-code-session-id': 'abc-123' }, '/v1/messages').sessionId, 'abc-123', 'sessionId 提取');
  eq(classifyClient({ 'user-agent': 'Claude/1.0 Electron/33' }, '/v1/messages').name, 'claude-desktop', 'Claude Desktop 识别');
  eq(classifyClient({ 'user-agent': 'ZCode/0.9.2' }, '/v1/messages').name, 'zcode', 'ZCode 识别');
  eq(classifyClient({ 'user-agent': 'openai-node/5.0' }, '/v1/chat/completions').name, 'openai-sdk', 'OpenAI SDK 识别');
  eq(classifyClient({ 'user-agent': 'curl/8.4.0' }, '/v1/chat/completions').name, 'curl', 'curl 识别');
  eq(classifyClient({ 'user-agent': 'python-requests/2.31' }, '/v1/chat/completions').name, 'python-requests', 'python-requests 识别');
  eq(classifyClient({ 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)' }, '/v1/messages').name, 'browser', '浏览器识别');
  eq(classifyClient({}, '/v1/messages').name, 'anthropic-format-client', '无 UA 的 Anthropic 路径兜底');
  eq(classifyClient({}, '/v1/chat/completions').name, 'unknown', '无 UA 的 Chat 路径标 unknown');
  eq(classifyClient({ 'user-agent': 'curl/8', 'x-client-name': 'my-script' }, '/v1/messages').name, 'my-script', 'X-Client-Name 优先');
  eq(classifyClient({ 'user-agent': 'x'.repeat(300) }, '/v1/messages').ua.length, 100, 'UA 截断 100 字符');
`);

// ================================================================
// 组2：5xx 熔断状态机
// ================================================================
runGroup('5xx-breaker', `
  const computeProviderScore = () => {}; // mock（真实评分依赖太重，这里只测状态机）
  ${extractFn(routerSrc, 'is5xxCooling')}
  ${extractFn(routerSrc, 'markProvider5xx')}
  ${extractConsts(routerSrc, 'SXX_')}
  const provider5xx = {};

  eq(is5xxCooling('A'), false, '初始不冷却');
  markProvider5xx('A'); markProvider5xx('A');
  eq(is5xxCooling('A'), false, '2连败未达阈值不冷却');
  markProvider5xx('A');
  eq(is5xxCooling('A'), true, '3连败触发冷却');
  provider5xx.A = { streak: 0, until: 0 };   // 模拟成功重置
  eq(is5xxCooling('A'), false, '成功后冷却解除');
`);

// ================================================================
// 组2b：findProviders —— 匹配忽略大小写，但转发必须用「配置里的原始模型名」
//      （amd 的 DeepSeek-V4-Flash 严格区分大小写，用请求的小写名转发会 404）
// ================================================================
runGroup('findProviders-case', `
  const PROVIDERS = {
    'amd':  { baseUrl: 'x', key: 'k', models: ['DeepSeek-V4-Flash', 'GLM-5.3-Flash'], aliases: {}, enabled: true },
    '商汤': { baseUrl: 'y', key: 'k', models: ['deepseek-v4-flash'], aliases: {}, enabled: true },
    '别名站': { baseUrl: 'z', key: 'k', models: ['m-real'], aliases: { 'GPT': 'm-real' }, enabled: true },
    '停用站': { baseUrl: 'w', key: 'k', models: ['deepseek-v4-flash'], aliases: {}, enabled: false },
  };
  ${extractFn(routerSrc, 'findProviders')}

  const r = findProviders('deepseek-v4-flash');
  eq(r.length, 2, '忽略大小写匹配到 2 个启用站（停用站不参与）');
  eq(r.find(x => x.provider === 'amd').realModel, 'DeepSeek-V4-Flash', '★amd 转发用配置原始名（大小写敏感）');
  eq(r.find(x => x.provider === '商汤').realModel, 'deepseek-v4-flash', '商汤转发其配置名');
  // 别名映射优先，且用别名目标名转发
  const a = findProviders('gpt');
  eq(a.length, 1, '别名匹配');
  eq(a[0].realModel, 'm-real', '别名转发映射目标名');
  eq(findProviders('不存在的模型').length, 0, '无匹配返回空');
`);

// ================================================================
// 组3：429 分类型处理（速率类只冷却 / 额度类才停用）+ 提醒计数（mock 时钟）
// ================================================================
runGroup('429-suspend', `
  const __t = { v: 1000000 };
  function __now() { return __t.v; }
  const notified = [], suspended = [];
  function sendNotify(m) { notified.push(m); }
  function addChangelog(s, d) { }
  function suspendProviderForQuota(n) { suspended.push(n); }
  function computeProviderScore() { }
  const provider429Cool = {};
  const PROVIDERS = { Y: { rps: 4 }, X: {}, Z: {} };   // Y 配了节流，X/Z 没配
  ${extractFn(routerSrc, 'is429Cooling').replace(/Date\.now\(\)/g, '__now()')}
  ${extractFn(routerSrc, 'markProvider429').replace(/Date\.now\(\)/g, '__now()')}
  ${extractConsts(routerSrc, 'R429_')}
  const provider429 = {};

  // 第 1 轮：连 5 次额度类 429 → 提醒 1
  for (let i = 0; i < 4; i++) markProvider429('X', 'quota exceeded');
  eq(notified.length, 0, '4连击未达提醒阈值');
  markProvider429('X', 'quota exceeded');
  eq(notified.length, 1, '5连击触发提醒1');
  eq(suspended.length, 0, '仅1次提醒不停用');
  eq(is429Cooling('X'), true, '撞429后进入秒级冷却');
  // 冷却期内再连击 → 不重复提醒
  for (let i = 0; i < 10; i++) markProvider429('X', 'quota exceeded');
  eq(notified.length, 1, '10分钟冷却内不重复提醒');
  eq(suspended.length, 0, '冷却内提醒数不变不停用');
  // 冷却过后连击 → 提醒 2 → 额度类停用
  __t.v += 11 * 60 * 1000;
  for (let i = 0; i < 5; i++) markProvider429('X', 'quota exceeded');
  eq(notified.length, 2, '冷却过后触发提醒2');
  eq(suspended.length, 1, '额度类两次提醒触发停用');
  eq(suspended[0], 'X', '停用的站名正确');
  eq(provider429.X.notifyCount, 2, 'notifyCount 当天不清零');

  // 关键回归：装了 rps/rpm 的站（自家节流生效中）的 429 不计数，绝不停用
  const notified2 = [], suspended2 = [];
  sendNotify = (m) => notified2.push(m);
  suspendProviderForQuota = (n) => suspended2.push(n);
  provider429.Y = { streak: 0, lastNotify: 0, notifyCount: 0 };
  __t.v += 11 * 60 * 1000;
  for (let i = 0; i < 5; i++) markProvider429('Y', '{"error":{"message":"rps exhausted"}}');
  __t.v += 11 * 60 * 1000;
  for (let i = 0; i < 5; i++) markProvider429('Y', '{"error":{"message":"rps exhausted"}}');
  eq(suspended2.length, 0, '★配了节流(rps/rpm)的站，429 不计入停用');

  // 关键回归：没配节流的站，无论哪种 429 文案（含魔搭 "too many requests"）都统一计数并停用
  const notified3 = [], suspended3 = [];
  sendNotify = (m) => notified3.push(m);
  suspendProviderForQuota = (n) => suspended3.push(n);
  __t.v += 11 * 60 * 1000;
  for (let i = 0; i < 5; i++) markProvider429('Z', '{"error":{"message":"too many requests"}}');
  eq(notified3.length, 1, '速率类也会提醒');
  __t.v += 11 * 60 * 1000;
  for (let i = 0; i < 5; i++) markProvider429('Z', '{"error":{"message":"too many requests"}}');
  eq(suspended3.length, 1, '★速率类 429 累计两次提醒同样停用（全站统一）');
  eq(suspended3[0], 'Z', '停用的站名正确');

  // 秒级冷却会自然过期
  __t.v += 3000;
  eq(is429Cooling('X'), false, '3秒后429冷却自动解除');
`);

// ================================================================
// 组3b：限额停用真正落盘 suspendProviderForQuota（回归：writeProviders(src) 写错参数就停不了站）
// ================================================================
runGroup('quota-suspend-write', `
  const os = require('os');
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-relay-suspend-'));
  const configPath = path.join(tmpdir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify([
    { name: 'A', baseUrl: 'https://a.example/v1', key: 'k', models: ['m'], enabled: true },
    { name: 'B', baseUrl: 'https://b.example/v1', key: 'k', models: ['m'], enabled: true }
  ]), 'utf8');
  const PROVIDERS = { A: { enabled: true }, B: { enabled: true } };
  const atomicWrite = (file, data) => fs.writeFileSync(file, data);
  const computeProviderScore = () => {};
  const addChangelog = () => {};
  const notified = [];
  const sendNotify = (m) => notified.push(m);
  const R429_SUSPEND_AFTER = 2;
  ${extractFn(routerSrc, 'validateProviders')}
  ${extractFn(routerSrc, 'backupProviders')}
  ${extractFn(routerSrc, 'writeProviders')}
  ${extractFn(routerSrc, 'todayKey')}
  ${extractFn(routerSrc, 'suspendProviderForQuota')}

  // markProvider429 的调用方式：只传站名，不传 list
  suspendProviderForQuota('A');
  const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const a = after.find(p => p.name === 'A'), b = after.find(p => p.name === 'B');
  ok(a.enabled === false, '★限额停用要真正写盘：无 list 参数也必须停用该站');
  eq(a.disabledBy, 'quota', '限额停用标记 disabledBy=quota（面板显示「限流停用」）');
  ok(!!a.quotaSuspendedAt, '记录停用日期（0 点恢复判据）');
  ok(b.enabled === true, '未触发的站不受影响');
  eq(PROVIDERS.A.enabled, false, '同步内存状态（不等热加载）');
  eq(notified.length, 1, '停用后发提醒');
  eq(fs.existsSync(configPath + '.bak'), true, '写盘前生成 .bak 备份');

  // 幂等：已停用的站不重复处理、不重复提醒
  suspendProviderForQuota('A');
  eq(notified.length, 1, '已停用的站不重复提醒');
  eq(JSON.parse(fs.readFileSync(configPath, 'utf8')).find(p => p.name === 'A').enabled, false, '重复调用保持停用');

  // 显式传入 list 时也写同一份
  const explicit = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  suspendProviderForQuota('B', explicit);
  eq(JSON.parse(fs.readFileSync(configPath, 'utf8')).find(p => p.name === 'B').enabled, false, '显式 list 参数同样落盘');
`);

// ================================================================
// 组4：长期记忆近似去重 isDuplicateFact
// ================================================================
runGroup('memory-dedup', `
  const memory = { longterm: [{ fact: '用户偏好使用深色主题的界面风格' }] };
  ${extractFn(routerSrc, 'isDuplicateFact')}

  eq(isDuplicateFact('用户偏好使用深色主题的界面风格'), true, '精确重复');
  eq(isDuplicateFact('用户偏好使用深色主题'), true, '新是旧子串→重复');
  eq(isDuplicateFact('用户偏好使用深色主题的界面风格设计'), true, '旧是新子串→重复');
  eq(isDuplicateFact('完全无关的一条新事实'), false, '无关不重复');
  eq(isDuplicateFact(''), true, '空白视为重复(拒收)');
  // 新更长时替换保留长者
  const before = memory.longterm[0].fact;
  isDuplicateFact('用户偏好使用深色主题的界面风格设计并支持自定义');
  eq(memory.longterm[0].fact !== before, true, '互为子串且新更长→已替换为更长者');
`);

// ================================================================
// 组5：请求体清洗 sanitizeBody / fixMessage / fixTool
// ================================================================
runGroup('sanitize', `
  ${extractFn(routerSrc, 'sanitizeBody')}
  ${extractFn(routerSrc, 'fixMessage')}
  ${extractFn(routerSrc, 'fixTool')}

  // Anthropic 风格 system 注入为 messages[0]
  const r1 = sanitizeBody({ system: '你是助手', messages: [{ role: 'user', content: 'hi' }] }, 'm1');
  eq(r1.messages.length, 2, 'system转换为system消息');
  eq(r1.messages[0].role, 'system', '注入的是system角色');
  eq(r1.model, 'm1', '使用真实模型名');
  // stream_options 注入
  const r2 = sanitizeBody({ stream: true, messages: [] }, 'm');
  eq(r2.stream_options && r2.stream_options.include_usage, true, '流式自动请求usage');
  // max_tokens 不静默截断（客户端明确要多少给多少）；0（Anthropic 预热缓存语义）转 1
  eq(sanitizeBody({ messages: [], max_tokens: 999999 }, 'm').max_tokens, 999999, 'max_tokens不静默截断');
  eq(sanitizeBody({ messages: [], max_tokens: 0 }, 'm').max_tokens, 1, 'max_tokens=0转1(预热语义)');
  eq(sanitizeBody({ messages: [] }, 'm').max_tokens, undefined, '未传max_tokens不注入');
  // reasoning_effort 透传
  eq(sanitizeBody({ messages: [], reasoning_effort: 'medium' }, 'm').reasoning_effort, 'medium', 'reasoning_effort透传');
  // Anthropic tool (input_schema) → OpenAI function
  const r3 = sanitizeBody({ messages: [], tools: [{ name: 'get', description: 'd', input_schema: { type: 'object' } }] }, 'm');
  eq(r3.tools[0].type, 'function', '工具转OpenAI格式');
  eq(r3.tools[0].function.name, 'get', '工具名保留');
  // content 数组全文本 → 折叠字符串
  const fixed = fixMessage({ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] });
  eq(fixed.content, 'a\\nb', '纯文本数组折叠为字符串');
  // 非纯文本数组保留
  const kept = fixMessage({ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: {} }] });
  ok(Array.isArray(kept.content), '含多模态块保留数组结构');
`);

// ================================================================
// 组5b：Responses 协议站请求体 sanitizeResponsesBody / parseResponsesUsageFromTail
// ================================================================
runGroup('responses-sanitize', `
  const RESPONSES_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  ${extractConsts(routerSrc, 'ANTHROPIC_ONLY_FIELDS')}
  ${extractConsts(routerSrc, 'CHAT_ONLY_FIELDS')}
  ${extractFn(routerSrc, 'sanitizeResponsesBody')}
  ${extractFn(routerSrc, 'chatMessagesToResponsesInput')}
  ${extractFn(routerSrc, 'responsesTool')}
  ${extractFn(routerSrc, 'normalizeResponsesToolChoice')}
  ${extractFn(routerSrc, 'anthropicRequestToChat')}
  ${extractFn(routerSrc, 'anthropicMessagesToChatMessages')}
  ${extractFn(routerSrc, 'anthropicMessageFromChat')}
  ${extractFn(routerSrc, 'anthropicError')}
  ${extractFn(routerSrc, 'responsesUsageToAnthropic')}
  ${extractFn(routerSrc, 'createSseParser')}
  ${extractFn(routerSrc, 'fixMessage')}
  ${extractFn(routerSrc, 'fixTool')}
  ${extractFn(routerSrc, 'sanitizeBody')}
  ${extractFn(routerSrc, 'responsesInputToChat')}

  // 核心回归：Responses 原字段必须原样透传（此前按 Chat 白名单被丢光，上游 400）
  const orig = {
    model: 'gpt-6.3-astra',
    input: [{ role: 'system', content: 'You are ZCode connectivity probe.' }, { role: 'user', content: 'hi' }],
    store: false, include: ['reasoning.encrypted_content'],
    reasoning: { effort: 'low' }, max_output_tokens: 512, stream: true,
  };
  const r = sanitizeResponsesBody(orig, 'real-model');
  eq(Array.isArray(r.input), true, 'input 原样保留');
  eq(r.input.length, 2, 'input 条数不变');
  eq(r.store, false, 'store 透传');
  eq(JSON.stringify(r.include), '["reasoning.encrypted_content"]', 'include 透传');
  eq(r.max_output_tokens, 512, 'max_output_tokens 透传');
  eq(r.stream, true, '强制 stream');
  eq(r.messages, undefined, '不残留 messages 字段');
  eq(r.model, 'real-model', '模型名用站配置的原始名');
  // 客户端明确要非流式也要强制流式（该协议站非流式直接 400 stream_required）
  eq(sanitizeResponsesBody({ input: [], stream: false }, 'm').stream, true, '非流式也强转流式');
  // reasoning.effort "none" 不被该模型支持 → 映射 low
  eq(sanitizeResponsesBody({ input: [], reasoning: { effort: 'none' } }, 'm').reasoning.effort, 'low', 'effort=none 映射 low');
  eq(sanitizeResponsesBody({ input: [], reasoning: { effort: 'high' } }, 'm').reasoning.effort, 'high', '合法 effort 保留');
  eq(sanitizeResponsesBody({ input: [], reasoning_effort: 'minimal' }, 'm').reasoning.effort, 'low', '顶层 reasoning_effort 也映射');
  // Chat 客户端（只有 messages）→ 转成 input，system 提到首条
  const rc = sanitizeResponsesBody({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], max_tokens: 256 }, 'm');
  eq(rc.input[0].role, 'system', 'Chat messages 转 input 且 system 前置');
  eq(rc.input.length, 2, 'system+user 两条');
  eq(rc.max_output_tokens, 256, 'Chat max_tokens 转 max_output_tokens');
  // OpenAI Chat 的 function 包裹工具拍平成 Responses 扁平格式
  const rt = sanitizeResponsesBody({ input: [], tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }] }, 'm');
  eq(rt.tools[0].name, 'f', '工具拍平后保留 name');
  eq(rt.tools[0].function, undefined, '工具不再保留 function 包裹');

  ${extractFn(routerSrc, 'parseResponsesUsageFromTail')}
  const u = parseResponsesUsageFromTail('{"response":{"usage":{"input_tokens":47,"output_tokens":5}}}');
  eq(u.prompt_tokens, 47, 'input_tokens → prompt_tokens');
  eq(u.completion_tokens, 5, 'output_tokens → completion_tokens');
  eq(parseResponsesUsageFromTail('{"type":"response.created"}'), null, '无 usage 返回 null');
  eq(parseResponsesUsageFromTail('{"usage":{"input_tokens":3463,"cached_tokens":3328,"output_tokens":14}}').prompt_tokens_details.cached_tokens, 3328, 'cached_tokens 提取');

  // Native Responses input accepts both array and string forms; a string input must not be replaced by []
  eq(sanitizeResponsesBody({ model: 'gpt', input: 'plain prompt', stream: true }, 'm').input, 'plain prompt', 'Responses string input 原样保留');
  // Anthropic Messages → canonical Chat → Responses: blocks, tool history, images, tool choice and limits
  const ar = anthropicRequestToChat({
    system: 'Be concise', max_tokens: 900, stop_sequences: ['END'], tool_choice: { type: 'tool', name: 'lookup' },
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'find' }, { type: 'tool_result', tool_use_id: 'tu1', content: 'found' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'lookup', input: { q: 'x' } }] },
    ],
  });
  eq(ar.stop, ['END'], 'Anthropic stop_sequences 转 stop');
  eq(ar.tool_choice.type, 'function', 'Anthropic named tool_choice 转 Chat function');
  eq(ar.messages[0].tool_call_id, 'tu1', 'Anthropic tool_result 转 tool role（tool 消息排在 user 文本前）');
  eq(ar.messages[1].role, 'user', 'tool_result 后的文本合并为后续 user 消息');
  eq(ar.messages[2].tool_calls[0].function.name, 'lookup', 'Anthropic tool_use 转 assistant.tool_calls');
  // tool_result 带 is_error 与图片块：都保留（B4）
  const trErr = anthropicMessagesToChatMessages([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'boom' }] }] }]);
  ok(trErr[0].content.startsWith('Error: '), 'is_error 标记保留');
  const trImg = anthropicMessagesToChatMessages([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }]);
  ok(trImg.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'image_url')), 'tool_result 里的图片保留为 image_url');
  // #4：一条 user 消息里多个 tool_result、其中一个带图 → 所有 tool 消息必须连续，不能夹 user
  const multiTr = anthropicMessagesToChatMessages([{ role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'A' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }] },
    { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'B' }] },
    { type: 'text', text: 'after' },
  ] }]);
  const toolIdx = multiTr.map((m, i) => m.role === 'tool' ? i : -1).filter(i => i >= 0);
  const imgMsgIdx = multiTr.findIndex(m => Array.isArray(m.content) && m.content.some(b => b.type === 'image_url'));
  ok(toolIdx.length === 2 && imgMsgIdx > toolIdx[1], '多个 tool_result 时 tool 消息连续，图片排在其后');
  // #6：Responses input 的 developer/system 角色不能丢
  const devChat = responsesInputToChat({ input: [{ role: 'developer', content: 'DEV RULES' }, { role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }] });
  ok(devChat.messages.some(m => m.role === 'system' && /DEV RULES/.test(m.content)), 'developer 角色保留为 system');
  ok(devChat.messages.some(m => m.role === 'system' && /SYS/.test(m.content)), 'system 角色保留');
  ok(devChat.messages.some(m => m.role === 'user' && m.content === 'hi'), 'user 消息保留');
  // #7：reasoning.effort / text.format 不能静默丢
  const effChat = responsesInputToChat({ input: 'hi', reasoning: { effort: 'xhigh' } });
  eq(effChat.reasoning_effort, 'high', 'reasoning.effort 映射为 reasoning_effort（高档夹到 high）');
  const fmtChat = responsesInputToChat({ input: 'hi', text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } } } });
  eq(fmtChat.response_format && fmtChat.response_format.type, 'json_schema', 'text.format.json_schema 映射为 response_format');
  // #8：function_call_output.output 为内容数组时拼文本，不 JSON.stringify
  const fco = responsesInputToChat({ input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'x' }, { type: 'input_text', text: 'y' }] }] });
  const toolMsg = fco.messages.find(m => m.role === 'tool');
  ok(toolMsg && toolMsg.content === 'x\\ny', 'function_call_output 数组拼成纯文本');
  // 复查补漏：parallel_tool_calls 三处映射
  eq(sanitizeBody({ messages: [], parallel_tool_calls: false }, 'm', false).parallel_tool_calls, false, 'Chat→Chat 保留 parallel_tool_calls');
  eq(sanitizeBody(responsesInputToChat({ input: 'hi', parallel_tool_calls: false }), 'm', false).parallel_tool_calls, false, 'Responses→Chat 保留 parallel_tool_calls');
  eq(anthropicRequestToChat({ messages: [], tool_choice: { type: 'auto', disable_parallel_tool_use: true } }).parallel_tool_calls, false, 'Anthropic disable_parallel_tool_use → parallel_tool_calls=false');
  eq(sanitizeResponsesBody({ input: 'hi', tool_choice: { type: 'auto', disable_parallel_tool_use: true } }, 'm', 'anthropic').parallel_tool_calls, false, 'Anthropic→Responses disable_parallel_tool_use');
  eq(sanitizeResponsesBody({ input: 'hi', parallel_tool_calls: false }, 'm', 'chat').parallel_tool_calls, false, 'Responses 客户端 parallel_tool_calls 保留');
  // 结构化输出映射：Chat/Anthropic → Responses text.format
  const rfResp = sanitizeResponsesBody({ messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' } }, 'm', 'chat');
  eq(rfResp.text && rfResp.text.format && rfResp.text.format.type, 'json_object', 'Chat response_format → Responses text.format');
  const rfAnthropic = anthropicRequestToChat({ messages: [], output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } });
  eq(rfAnthropic.response_format && rfAnthropic.response_format.type, 'json_schema', 'Anthropic output_config.format → Chat response_format');
  const rfAnthropicResp = sanitizeResponsesBody({ input: 'hi', output_config: { format: { type: 'json_object' } } }, 'm', 'anthropic');
  eq(rfAnthropicResp.text && rfAnthropicResp.text.format && rfAnthropicResp.text.format.type, 'json_object', 'Anthropic output_config.format → Responses text.format');
  // 复查①：anthropicRequestToChat 映射出的 response_format 不得泄漏给 Responses 上游
  eq(rfAnthropicResp.response_format, undefined, 'Anthropic→Responses 不泄漏 response_format');
  // 复查②：strict 只在客户端明确 true 时传 true，缺省 false
  const noStrict = sanitizeResponsesBody({ messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_schema', json_schema: { name: 's', schema: { type: 'object' } } } }, 'm', 'chat');
  eq(noStrict.text.format.strict, false, 'strict 缺省 false');
  eq(anthropicRequestToChat({ messages: [], output_config: { format: { type: 'json_schema', schema: { type: 'object' }, strict: true } } }).response_format.json_schema.strict, true, 'strict 显式 true 保留');
  eq(responsesInputToChat({ input: 'hi', text: { format: { type: 'json_schema', schema: { type: 'object' }, strict: true } } }).response_format.json_schema.strict, true, 'Responses→Chat strict true 保留');
  // type:message 缺 role 按 user 处理
  const msgNoRole = responsesInputToChat({ input: [{ type: 'message', content: [{ type: 'input_text', text: 'HELLO' }] }] });
  ok(msgNoRole.messages.some(m => m.role === 'user' && m.content === 'HELLO'), 'type:message 无 role 按 user 处理');
  // 非 anthropic 客户端夹带 Anthropic 字段同样剥离（100 站 400 Unsupported parameter: output_config）
  const strayLeak = sanitizeResponsesBody({ input: 'hi', output_config: { effort: 'high' }, safeguards: 'x' }, 'm', 'chat');
  eq(strayLeak.output_config, undefined, 'chat 客户端夹带 output_config 也被剥');
  eq(strayLeak.safeguards, undefined, 'chat 客户端夹带 safeguards 也被剥');
  // adaptive thinking + output_config.effort（Claude Code 新版）
  eq(anthropicRequestToChat({ messages: [], thinking: { type: 'adaptive' }, output_config: { effort: 'high' } }).reasoning_effort, 'high', 'adaptive thinking → reasoning_effort');
  eq(sanitizeResponsesBody({ input: [], thinking: { type: 'adaptive' }, output_config: { effort: 'max' } }, 'm', 'anthropic').reasoning.effort, 'max', 'adaptive thinking → Responses effort');
  // Responses 站同样剥 Anthropic 专属字段（B2）
  const leak = sanitizeResponsesBody({ input: 'hi', safeguards: 'x', output_config: { effort: 'max' }, betas: ['a'], top_k: 5 }, 'm', 'anthropic');
  eq(leak.safeguards, undefined, 'Responses 剥离 safeguards');
  eq(leak.output_config, undefined, 'Responses 剥离 output_config');
  eq(leak.betas, undefined, 'Responses 剥离 betas');
  eq(leak.top_k, undefined, 'Responses 剥离 top_k');
  // B8：Chat 客户端 → Responses 站，Chat 专属字段同样剥离
  const chatLeak = sanitizeResponsesBody({ messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' }, presence_penalty: 0.5, seed: 7, logprobs: true }, 'm', 'chat');
  eq(chatLeak.response_format, undefined, 'Responses 剥离 response_format');
  eq(chatLeak.presence_penalty, undefined, 'Responses 剥离 presence_penalty');
  eq(chatLeak.seed, undefined, 'Responses 剥离 seed');
  eq(chatLeak.logprobs, undefined, 'Responses 剥离 logprobs');
  // usage 换算不重复计费（H3）
  eq(responsesUsageToAnthropic({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } }).input_tokens, 40, 'input_tokens 不含缓存');
  eq(responsesUsageToAnthropic({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } }).cache_read_input_tokens, 60, '缓存单列');
  // 有 tool_calls 即使 finish_reason=stop 也判 tool_use（H1）
  eq(anthropicMessageFromChat({ choices: [{ finish_reason: 'stop', message: { content: '', tool_calls: [{ id: 'x', function: { name: 'f', arguments: '{}' } }] } }] }, 'm').stop_reason, 'tool_use', 'tool_calls 优先于 finish_reason');
  const anthResponses = sanitizeResponsesBody({
    system: 'Be concise', max_tokens: 900, tool_choice: { type: 'tool', name: 'lookup' },
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'lookup', input: { q: 'x' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'found' }] }],
  }, 'm', 'anthropic');
  eq(anthResponses.input[0].role, 'system', 'Anthropic system 转 input 首项');
  eq(anthResponses.input[1].type, 'function_call', 'Anthropic tool_use 转 Responses function_call');
  eq(anthResponses.input[2].type, 'function_call_output', 'Anthropic tool_result 转 Responses function_call_output');
  eq(anthResponses.max_output_tokens, 900, 'Anthropic max_tokens 转 Responses max_output_tokens');
  eq(anthResponses.tools[0].name, 'lookup', 'Anthropic input_schema 转 Responses tool');
  eq(anthResponses.tool_choice.name, 'lookup', 'Anthropic named tool_choice 转 Responses function');
  // Chat OpenAI image blocks remain multimodal Responses input items
  const imgInput = chatMessagesToResponsesInput([{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'https://img.test/a.png' } }] }]);
  eq(imgInput[0].content[1].type, 'input_image', 'Chat image_url 转 Responses input_image');
  eq(imgInput[0].content[1].image_url, 'https://img.test/a.png', 'image_url 保留');

  const anthMsg = anthropicMessageFromChat({ model: 'm', choices: [{ finish_reason: 'tool_calls', message: { content: 'calling', tool_calls: [{ id: 'tu1', function: { name: 'lookup', arguments: '{"q":"x"}' } }] } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }, 'm', 'msg_test');
  eq(anthMsg.type, 'message', 'Anthropic 非流式响应 type');
  eq(anthMsg.stop_reason, 'tool_use', 'Chat tool_calls → Anthropic tool_use stop');
  eq(anthMsg.content[1].type, 'tool_use', 'Chat tool_calls → Anthropic tool_use block');
  eq(anthMsg.usage.input_tokens, 5, 'Chat usage → Anthropic input_tokens');
  eq(anthropicError(401, 'bad').error.type, 'authentication_error', 'Anthropic 401 error schema');
  eq(responsesUsageToAnthropic({ prompt_tokens: 12, completion_tokens: 4 }).output_tokens, 4, 'Responses usage → Anthropic usage');

  // Incremental SSE parser: CRLF, multiple data lines, partial frames and split UTF-8 characters
  const { StringDecoder } = require('string_decoder');
  const events = [];
  const parser = createSseParser(e => events.push(e), StringDecoder);
  const sseBytes = Buffer.from('event: demo\\r\\ndata: 温\\r\\ndata: 泉\\r\\n\\r\\n', 'utf8');
  const utf8Cut = sseBytes.indexOf(Buffer.from('温', 'utf8')) + 1;
  parser.push(sseBytes.subarray(0, utf8Cut));
  parser.push(sseBytes.subarray(utf8Cut));
  parser.end();
  eq(events.length, 1, '分块 SSE 只派发一个事件');
  eq(events[0].event, 'demo', 'SSE event 名保留');
  eq(events[0].data, '温\\n泉', '多 data 行按 SSE 规则合并且 UTF-8 正确');

  // Chat 工具链 → Responses input items（不转换的话第二轮工具调用会被当普通文字）
  const conv = chatMessagesToResponsesInput([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'weather?' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Beijing"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '22C sunny' },
  ]);
  eq(conv.length, 4, 'system/user/function_call/function_call_output 共4项');
  eq(conv[2].type, 'function_call', 'assistant.tool_calls → function_call');
  eq(conv[2].call_id, 'call_1', 'call_id 保留');
  eq(conv[2].name, 'get_weather', '工具名保留');
  eq(conv[2].arguments, '{"city":"Beijing"}', '参数原样保留');
  eq(conv[3].type, 'function_call_output', 'role:tool → function_call_output');
  eq(conv[3].output, '22C sunny', '工具输出保留');
  // 空 assistant（无 tool_calls、content 为 null）不产生多余项
  eq(chatMessagesToResponsesInput([{ role: 'assistant', content: null }]).length, 0, '空 assistant 被跳过');
`);

// ================================================================
// 组6：key 脱敏 / 配置校验 / URL 规范化
// ================================================================
runGroup('misc-router', `
  ${extractFn(routerSrc, 'maskKey')}
  ${extractFn(routerSrc, 'validateProviders')}
  ${extractFn(routerSrc, 'normalizeBase')}
  ${extractFn(routerSrc, 'isValidProbeInterval')}
  ${extractFn(routerSrc, 'validateSettings')}
  ${extractConsts(routerSrc, 'MAX_TIMER_MS')}
  ${extractConsts(routerSrc, 'MAX_PROBE_INTERVAL_MIN')}

  eq(maskKey('sk-abcdefghijklmnop'), 'sk-***mnop', '长key首3尾4脱敏');
  eq(maskKey('12345678'), '***', '8字符key全遮');
  eq(maskKey(''), '', '空key返回空');
  eq(validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'] }]), null, '合法配置通过');
  eq(validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'], api: 'responses' }]), null, 'Responses provider 配置通过');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'], api: 'unknown' }]) === 'string', '未知 provider api 协议报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: [] }]) === 'string', '空models报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k' }]) === 'string', '缺失models报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: [1] }]) === 'string', '非字符串models报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'], aliases: [] }]) === 'string', 'aliases数组报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'], rps: -1 }]) === 'string', '负rps报错');
  ok(typeof validateProviders([]) === 'string', '空列表报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'] }, { name: 'a', baseUrl: 'https://y.com/v1', key: 'k', models: ['m'] }]) === 'string', '重名报错');
  ok(typeof validateProviders([{ name: '__proto__', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'] }]) === 'string', '原型敏感 provider 名称报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://user:pass@x.com/v1', key: 'k', models: ['m'] }]) === 'string', '带userinfo的上游URL报错');
  ok(typeof validateProviders([{ name: 'a', baseUrl: 'https://x.com/v1', key: 'k', models: ['m'], aliases: { alias: 1 } }]) === 'string', '非字符串别名目标报错');
  eq(validateSettings({ apiKey: 'fixture-key', priority: ['a'], bindLan: true, probeIntervalMin: 30, assistant: { baseUrl: '', key: '', model: '' } }), null, '合法 settings 通过校验');
  ok(typeof validateSettings({ bindLan: 'true' }) === 'string', '非布尔 bindLan 报错');
  ok(typeof validateSettings({ priority: ['a', 1] }) === 'string', '含非字符串的 priority 报错');
  ok(typeof validateSettings({ assistant: [] }) === 'string', 'assistant 数组报错');
  eq(normalizeBase('https://x.com/v1/'), 'https://x.com/v1', '尾斜杠去除');
`);

// ================================================================
// 组6b：管理来源、探活定时器边界与限流预占
// ================================================================
runGroup('admin-and-scheduling-guards', `
  ${extractFn(routerSrc, 'isLoopbackAddress')}
  ${extractFn(routerSrc, 'isLoopbackRequest')}
  ${extractFn(routerSrc, 'adminAllowed')}
  ${extractFn(routerSrc, 'needsBindRetry')}
  ${extractFn(routerSrc, 'isValidProbeInterval')}
  ${extractConsts(routerSrc, 'MAX_TIMER_MS')}
  ${extractConsts(routerSrc, 'MAX_PROBE_INTERVAL_MIN')}
  const MY_PORT = 3099;
  eq(isLoopbackAddress('127.0.0.1'), true, 'IPv4 loopback accepted');
  eq(isLoopbackAddress('::1'), true, 'IPv6 loopback accepted');
  eq(isLoopbackAddress('::ffff:127.0.0.1'), true, 'IPv4-mapped IPv6 loopback accepted');
  eq(isLoopbackAddress('192.168.1.2'), false, 'LAN address rejected as admin source');
  const localReq = { socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { host: 'localhost:3099' } };
  eq(adminAllowed(localReq), true, 'local admin request without Origin accepted');
  eq(isLoopbackRequest({ ...localReq, headers: { host: '127.0.0.1:3099' } }), true, 'IPv4 loopback Host accepted');
  eq(isLoopbackRequest({ ...localReq, headers: { host: '[::1]:3099' } }), true, 'IPv6 loopback Host accepted');
  eq(isLoopbackRequest({ ...localReq, headers: { host: 'attacker@localhost:3099' } }), false, 'Host userinfo rejected');
  eq(adminAllowed({ ...localReq, headers: { ...localReq.headers, origin: 'http://localhost.attacker.example:3099' } }), false, 'lookalike Origin rejected');
  eq(adminAllowed({ ...localReq, headers: { ...localReq.headers, origin: 'http://localhost:3100' } }), false, 'wrong Origin port rejected');
  eq(adminAllowed({ ...localReq, headers: { ...localReq.headers, origin: 'http://attacker@localhost:3099' } }), false, 'Origin userinfo rejected');
  eq(adminAllowed({ ...localReq, headers: { ...localReq.headers, origin: 'https://localhost:3099' } }), false, 'non-HTTP Origin rejected');
  eq(needsBindRetry('0.0.0.0', '127.0.0.1', '0.0.0.0'), false, 'failed listener target is not retried repeatedly');
  eq(needsBindRetry('127.0.0.1', '127.0.0.1', null), false, 'current listener target is not retried');
  eq(needsBindRetry('127.0.0.2', '127.0.0.1', '0.0.0.0'), true, 'newer bind target can be retried once');
  eq(isValidProbeInterval(1), true, 'minimum probe interval accepted');
  eq(isValidProbeInterval(MAX_PROBE_INTERVAL_MIN), true, 'largest timer-safe probe interval accepted');
  eq(isValidProbeInterval(MAX_PROBE_INTERVAL_MIN + 1), false, 'interval above timer clamp rejected');
  eq(isValidProbeInterval(1.5), false, 'fractional interval rejected');
  const PROVIDERS = { A: { rps: 1, rpm: 1 } };
  const rpsWindow = {}, rpmWindow = {};
  ${extractFn(routerSrc, 'canSendNow')}
  ${extractFn(routerSrc, 'markSent')}
  ${extractFn(routerSrc, 'reserveSendSlot')}
  eq(reserveSendSlot('A'), true, 'first request atomically reserves a slot');
  eq(reserveSendSlot('A'), false, 'second request sees reserved RPS/RPM slot');
`);

// ================================================================
// 组7：前端 scanJsonObjects / extractName / normUrl
// ================================================================
runGroup('frontend', `
  ${escapeHtmlSrc}
  ${extractConsts(appSrc, 'CHAT_ROLE_CLASSES')}
  ${actionLabelsSrc}
  ${extractFn(appSrc, 'chatRoleClass')}
  ${extractFn(appSrc, 'proposalActionLabel')}
  ${extractFn(appSrc, 'setModelOptions')}
  ${extractFn(appSrc, 'isCurrentModal')}
  ${extractFn(appSrc, 'scanJsonObjects')}
  ${extractFn(appSrc, 'extractName')}
  ${extractFn(appSrc, 'normUrl')}

  eq(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;', 'HTML payload is escaped');
  const attrChars = '"' + String.fromCharCode(39) + '&';
  eq(escapeHtml(attrChars), '&quot;&#39;&amp;', 'HTML attribute characters are escaped');
  eq(chatRoleClass('user'), 'user', 'known user chat role is allowed');
  eq(chatRoleClass('assistant'), 'assistant', 'known assistant chat role is allowed');
  eq(chatRoleClass('constructor'), null, 'constructor chat role is rejected');
  eq(chatRoleClass('__proto__'), null, 'prototype chat role is rejected');
  eq(proposalActionLabel('add'), '➕ 新增', 'known proposal action is labeled');
  eq(proposalActionLabel('update'), '✏️ 更新', 'known update action is labeled');
  eq(proposalActionLabel('delete'), '🗑️ 删除', 'known delete action is labeled');
  eq(proposalActionLabel('constructor'), '未知操作', 'constructor proposal action is rejected');
  eq(proposalActionLabel('__proto__'), '未知操作', 'prototype proposal action is rejected');
  let modalGeneration = 4;
  eq(isCurrentModal(4), true, 'current modal generation is accepted');
  eq(isCurrentModal(3), false, 'stale modal generation is rejected');
  const document = { createElement: () => ({}) };
  const select = { textContent: 'old', options: [], appendChild(option) { this.options.push(option); } };
  const htmlModel = '<img src=x onerror=alert(1)>';
  setModelOptions(select, [htmlModel]);
  eq(select.textContent, '', 'model selector is cleared without HTML parsing');
  eq(select.options[0].value, htmlModel, 'model option value is assigned as a string');
  eq(select.options[0].textContent, htmlModel, 'model option label is assigned as text');

  eq(scanJsonObjects('{"tool":"status"}').length, 1, '单JSON提取');
  eq(scanJsonObjects('先 {"tool":"probe"} 再 {"tool":"status"}').length, 2, '多JSON提取');
  eq(scanJsonObjects('{"tool":"toggle","name":"a{b}c"}').length, 1, '字符串内花括号不干扰');
  eq(scanJsonObjects('{"tool":"check","nested":{"x":1}}')[0].obj.nested.x, 1, '嵌套对象完整提取');
  eq(scanJsonObjects('{"unclosed": 1').length, 0, '未闭合不产出');
  eq(scanJsonObjects('纯文本没有json').length, 0, '纯文本零产出');
  // 转义引号场景（用 chr(92) 拼接，避免测试代码自身多重转义）
  const bs = String.fromCharCode(92);
  const escJson = '{"memory":{"remember":"he said ' + bs + '"hi' + bs + '" ok"}}';
  const escParsed = scanJsonObjects(escJson);
  eq(escParsed.length, 1, '转义引号JSON可提取');
  eq(escParsed[0] && escParsed[0].obj.memory.remember, 'he said "hi" ok', '转义引号正确解析');

  eq(extractName('https://api.xiaomimimo.com/v1'), 'xiaomimimo', '跳过api前缀');
  eq(extractName('https://api.openai.com/v1'), 'openai', '跳过api+TLD');
  eq(extractName('https://openrouter.ai/api/v1'), 'openrouter', 'ai域名取主体');
  eq(extractName('https://tabitoken.com/v1'), 'tabitoken', '普通域名');
  eq(extractName('not-a-url'), 'new-site', '无URL兜底');

  eq(normUrl('https://X.com/v1/'), normUrl('https://x.com/v1'), 'URL归一大小写+尾斜杠');
`);

// ================================================================
// 组7b：模态替换或关闭时结算旧确认框
// ================================================================
runGroup('modal-cancellation', `
  class Promise {
    constructor(executor) { this.value = 'pending'; executor(value => { this.value = value; }); }
  }
  let modalGeneration = 0;
  let modalCancel = null;
  const elements = {
    '#modalBody': { innerHTML: '' },
    '#modalRoot': { hidden: true, classList: {
      add() { elements['#modalRoot'].hidden = true; },
      remove() { elements['#modalRoot'].hidden = false; },
    }, addEventListener() {} },
    '#cfNo': {},
    '#cfYes': {},
  };
  const $ = selector => elements[selector];
  ${escapeHtmlSrc}
  ${extractFn(appSrc, 'isCurrentModal')}
  ${extractFn(appSrc, 'openModal')}
  ${extractFn(appSrc, 'closeModal')}
  ${extractFn(appSrc, 'confirmDlg')}

  const replacedPrompt = confirmDlg('old', 'confirm?');
  openModal('<p>new modal</p>');
  eq(replacedPrompt.value, false, 'replacing a confirm modal resolves it as cancelled');
  eq(elements['#modalRoot'].hidden, false, 'replacement modal remains open after old cancellation');
  const closedPrompt = confirmDlg('another', 'confirm?');
  closeModal();
  eq(closedPrompt.value, false, 'closing a confirm modal resolves it as cancelled');
  eq(elements['#modalRoot'].hidden, true, 'closing confirm leaves modal root hidden');
`);

// ================================================================
// 组7c：Supervisor 健康响应必须匹配 models API 契约
// ================================================================
runGroup('supervisor-health', `
  ${extractFn(supervisorSrc, 'isHealthyModelsResponse')}
  eq(isHealthyModelsResponse(200, '{"object":"list","data":[]}'), true, 'empty models list is healthy');
  eq(isHealthyModelsResponse(200, '{"object":"list","data":[{"id":"m"}]}'), true, 'models response shape is healthy');
  eq(isHealthyModelsResponse(200, '{"ok":true}'), false, 'unrelated HTTP 200 body is not healthy');
  eq(isHealthyModelsResponse(503, '{"object":"list","data":[]}'), false, 'non-200 models response is not healthy');
  eq(isHealthyModelsResponse(200, 'not-json'), false, 'malformed models response is not healthy');
`);

// ================================================================
// 组8：可重复的配置夹具（不依赖 .gitignore 中的个人 providers/settings）
// ================================================================
runGroup('config-fixtures', `
  const fixture = [{ name: 'fixture', baseUrl: 'https://fixture.example/v1', key: 'fixture-key', models: ['fixture-model'], aliases: {}, api: 'responses', enabled: true }];
  ${extractFn(routerSrc, 'validateProviders')}
  eq(validateProviders(fixture), null, '仓库内固定 provider fixture 通过校验');
  const fixtureSettings = { apiKey: 'fixture-key', priority: ['fixture'], bindLan: false, probeIntervalMin: 30 };
  ok(Array.isArray(fixtureSettings.priority), 'fixture settings.priority 是数组');
  ok(typeof fixtureSettings.bindLan === 'boolean', 'fixture settings.bindLan 是布尔');
`);

// ---------- 汇总 ----------
console.log('');
console.log('════════════════════════════════════');
console.log(`  测试结果: ✅ ${passed} 通过  ❌ ${failed} 失败`);
console.log('════════════════════════════════════');
if (failures.length) {
  console.log('\n失败明细:');
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}

const integration = spawnSync(process.execPath, [path.join(__dirname, 'integration.js')], { stdio: 'inherit' });
if (integration.error) {
  console.error(`集成测试启动失败: ${integration.error.message}`);
  process.exit(1);
}
if (integration.status !== 0) process.exit(integration.status || 1);
