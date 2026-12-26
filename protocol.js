/**
 * One-Relay 协议转换层（纯函数、零依赖、无 I/O）
 *
 * 被 router.js 与测试共同 require。约定：
 *   - 不 require http/fs/net，不读写全局状态，不 console.log
 *   - 输出兼容三种协议：OpenAI Chat Completions / OpenAI Responses / Anthropic Messages
 *   - 所有 Anthropic 专属字段（betas/safeguards/output_config/top_k…）在本层剥离，不得泄漏给 Chat/Responses 上游
 */

// Anthropic 客户端专属、Chat/Responses 上游不认识也不该收到的顶层字段（透传会给上游造成 400）
const ANTHROPIC_ONLY_FIELDS = ['thinking', 'metadata', 'top_k', 'betas', 'context_management', 'service_tier', 'output_config', 'output_format', 'mcp_servers', 'anthropic_version', 'cache_control', 'container', 'safeguards', 'diagnostics', 'inference_geo', 'speed', 'user_profile_id', 'workspace_id'];

// Responses 协议站请求体归一化：保留 Responses 原字段，只转换客户端协议专属字段。
const RESPONSES_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Chat 专属、Responses 上游不认识的字段（Chat 客户端 → Responses 站时剥离，B8）
const CHAT_ONLY_FIELDS = ['response_format', 'presence_penalty', 'frequency_penalty', 'seed', 'logprobs', 'top_logprobs', 'n', 'function_call', 'functions', 'stop', 'stream_options', 'reasoning_effort', 'logit_bias', 'modalities', 'audio', 'prediction', 'web_search_options', 'verbosity'];

// ============ 请求体清洗 ============
// passthroughExtras：逐字透传客户端原始字段（只删本代理必须改写的几个），
// 用于会携带非标准参数的上游（如崇祯模拟器发 max_completion_tokens:384000）。
// 白名单式重写会把这些字段静默丢掉，导致上游用默认值——输出被截断、长 JSON 解析失败。
function sanitizeBody(parsed, realModel, passthroughExtras) {
  const out = { model: realModel };
  if (passthroughExtras) {
    for (const k of Object.keys(parsed)) {
      // 这几个由下面的逻辑统一处理/必须改写，不能原样带过去
      if (k === 'model' || k === 'messages' || k === 'system' || k === 'stop_sequences' || k === 'role' || k === 'multi_round_fc') continue;
      out[k] = parsed[k];
    }
  }

  let messages = Array.isArray(parsed.messages) ? parsed.messages.map(fixMessage) : [];
  if (parsed.system !== undefined) {
    let sysText = '';
    if (typeof parsed.system === 'string') sysText = parsed.system;
    else if (Array.isArray(parsed.system)) {
      sysText = parsed.system.map(b => (typeof b === 'string' ? b : (b && b.text) || '')).join('\n\n');
    }
    if (sysText) messages = [{ role: 'system', content: sysText }, ...messages];
  }
  out.messages = messages;

  if (typeof parsed.stream === 'boolean') out.stream = parsed.stream;
  // 请求流式 usage（token 统计依赖：OpenAI 标准，不兼容的站会忽略该字段）
  if (out.stream === true) out.stream_options = { include_usage: true };
  if (parsed.temperature !== undefined) out.temperature = parsed.temperature;
  if (parsed.top_p !== undefined) out.top_p = parsed.top_p;
  if (typeof parsed.stop === 'string' || Array.isArray(parsed.stop)) out.stop = parsed.stop;
  if (parsed.presence_penalty !== undefined) out.presence_penalty = parsed.presence_penalty;
  if (parsed.frequency_penalty !== undefined) out.frequency_penalty = parsed.frequency_penalty;
  if (parsed.max_tokens !== undefined) {
    // `0` = Anthropic 的「预热缓存、不生成」语义：Chat 站不认 0，转 1；>32768 不截断（客户端要多少给多少）
    const mt = Number(parsed.max_tokens);
    out.max_tokens = Number.isFinite(mt) && mt > 0 ? mt : (mt === 0 ? 1 : 8192);
  }
  // 新版字段名，语义同 max_tokens。不夹取上限：客户端明确要多少就传多少（夹取会把长输出截断）
  if (parsed.max_completion_tokens !== undefined && Number(parsed.max_completion_tokens) > 0) {
    out.max_completion_tokens = Number(parsed.max_completion_tokens);
  }
  if (Array.isArray(parsed.tools) && parsed.tools.length > 0) out.tools = parsed.tools.map(fixTool);
  if (parsed.tool_choice !== undefined) out.tool_choice = parsed.tool_choice;
  if (parsed.response_format !== undefined) out.response_format = parsed.response_format;
  if (parsed.reasoning_effort !== undefined) out.reasoning_effort = parsed.reasoning_effort;
  if (parsed.parallel_tool_calls !== undefined) out.parallel_tool_calls = parsed.parallel_tool_calls;
  if (Array.isArray(parsed.stop_sequences) && out.stop === undefined) out.stop = parsed.stop_sequences;

  return out;
}

function sanitizeResponsesBody(parsed, realModel, clientProtocol = 'chat') {
  const source = clientProtocol === 'anthropic' ? anthropicRequestToChat(parsed) : parsed;
  const out = {};
  for (const k of Object.keys(source)) {
    if (k === 'model' || k === 'messages' || k === 'system' || k === 'stream_options' ||
        k === 'max_tokens' || k === 'max_completion_tokens' || k === 'reasoning_effort' ||
        k === 'thinking' || k === 'enable_thinking' || k === 'anthropic_version' ||
        k === 'stop' || k === 'stop_sequences' || k === 'tool_choice') continue;
    // Anthropic 专属字段（betas/safeguards/output_config/top_k…）Responses 站同样不认识，必须剥掉
    // 不限 clientProtocol：任何客户端夹带的 Anthropic 字段都不该进 Responses 上游（100 站实测 400 Unsupported parameter: output_config）
    if (ANTHROPIC_ONLY_FIELDS.includes(k)) continue;
    // B8：Chat 专属字段（response_format/presence_penalty/seed…）Responses 站也不认，剥掉
    // Anthropic 分支同样要剥：anthropicRequestToChat 会把 output_config.format 映射出 response_format，
    // 但 Responses 该用 text.format（下面已按 output_config.format 单独生成），不能再漏一份 response_format 给上游
    if (clientProtocol === 'chat' && CHAT_ONLY_FIELDS.includes(k)) continue;
    if (clientProtocol === 'anthropic' && CHAT_ONLY_FIELDS.includes(k)) continue;
    out[k] = source[k];
  }
  out.model = realModel;
  out.stream = true; // Responses-only upstream may require streaming even for a non-stream client
  // Preserve Responses input in either supported form (string or array); only Chat/Anthropic messages are converted.
  if (!Object.prototype.hasOwnProperty.call(source, 'input')) {
    const messages = Array.isArray(source.messages) ? source.messages.map(fixMessage) : [];
    if (source.system !== undefined) {
      const sysText = typeof source.system === 'string' ? source.system
        : Array.isArray(source.system) ? source.system.map(b => typeof b === 'string' ? b : (b && b.text) || '').join('\n\n') : '';
      if (sysText) messages.unshift({ role: 'system', content: sysText });
    }
    out.input = chatMessagesToResponsesInput(messages);
  }
  if (source.system !== undefined && !out.instructions && !Array.isArray(source.messages) && !Object.prototype.hasOwnProperty.call(source, 'input')) {
    out.instructions = typeof source.system === 'string' ? source.system : '';
  }
  const effort = (source.reasoning && source.reasoning.effort) || source.reasoning_effort;
  if (source.thinking && source.thinking.type === 'enabled') {
    const budget = Number(source.thinking.budget_tokens) || 0;
    out.reasoning = { ...(source.reasoning || {}), effort: budget >= 8192 ? 'high' : budget >= 4096 ? 'medium' : 'low' };
  } else if (source.thinking && source.thinking.type === 'adaptive') {
    // Claude Code 新版：thinking:{"type":"adaptive"} + output_config:{"effort":"max"}
    const eff = String((source.output_config && source.output_config.effort) || 'medium').toLowerCase();
    out.reasoning = { ...(source.reasoning || {}), effort: RESPONSES_EFFORTS.includes(eff) ? eff : 'medium' };
  } else if (source.thinking && source.thinking.type === 'disabled') {
    out.reasoning = { ...(source.reasoning || {}), effort: 'low' };
  } else if (effort !== undefined) {
    const eff = String(effort).toLowerCase();
    out.reasoning = { ...(source.reasoning || {}), effort: RESPONSES_EFFORTS.includes(eff) ? eff : 'low' };
  }
  if (out.max_output_tokens === undefined) {
    const mt = Number(source.max_output_tokens || source.max_completion_tokens || source.max_tokens);
    if (mt > 0) out.max_output_tokens = mt;
  }
  if (Array.isArray(source.tools) && source.tools.length) {
    out.tools = source.tools.map(responsesTool);
  }
  const choice = normalizeResponsesToolChoice(source.tool_choice, clientProtocol);
  if (choice !== undefined) out.tool_choice = choice;
  // Anthropic 的 disable_parallel_tool_use ↔ Responses 的 parallel_tool_calls
  if (source.tool_choice && typeof source.tool_choice === 'object' && source.tool_choice.disable_parallel_tool_use === true) {
    out.parallel_tool_calls = false;
  }
  // 结构化输出：Chat response_format / Anthropic output_config.format → Responses text.format
  const rf = source.response_format;
  if (rf && typeof rf === 'object') {
    if (rf.type === 'json_schema' && rf.json_schema) {
      out.text = { ...(out.text || {}), format: { type: 'json_schema', name: rf.json_schema.name || 'response', schema: rf.json_schema.schema, strict: rf.json_schema.strict === true } };
    } else if (rf.type === 'json_object') {
      out.text = { ...(out.text || {}), format: { type: 'json_object' } };
    }
  } else if (clientProtocol === 'anthropic' && source.output_config && source.output_config.format && typeof source.output_config.format === 'object') {
    const f = source.output_config.format;
    if (f.type === 'json_schema' && f.schema) out.text = { ...(out.text || {}), format: { type: 'json_schema', name: f.name || 'response', schema: f.schema, strict: f.strict === true } };
    else if (f.type === 'json_object') out.text = { ...(out.text || {}), format: { type: 'json_object' } };
  }
  return out;
}

function responsesTool(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  if (tool.function && typeof tool.function === 'object') {
    return { ...tool.function, type: 'function' };
  }
  if (tool.input_schema) {
    return { type: 'function', name: tool.name, description: tool.description || '', parameters: tool.input_schema };
  }
  return tool;
}

function normalizeResponsesToolChoice(choice, clientProtocol) {
  if (choice === undefined) return undefined;
  if (clientProtocol === 'anthropic' && choice && typeof choice === 'object') {
    if (choice.type === 'any') return 'required';
    if (choice.type === 'tool' && choice.name) return { type: 'function', name: choice.name };
    if (choice.type === 'auto' || choice.type === 'none') return choice.type;
  }
  if (choice && typeof choice === 'object' && choice.type === 'function' && choice.function) {
    return { type: 'function', name: choice.function.name };
  }
  return choice;
}

// Anthropic Messages input → canonical Chat messages, reused by Chat and Responses upstreams.
function anthropicRequestToChat(parsed) {
  const out = { ...parsed, messages: anthropicMessagesToChatMessages(parsed.messages || []) };
  const choice = parsed.tool_choice;
  if (choice && typeof choice === 'object') {
    if (choice.type === 'any') out.tool_choice = 'required';
    else if (choice.type === 'tool' && choice.name) out.tool_choice = { type: 'function', function: { name: choice.name } };
    else if (choice.type === 'auto' || choice.type === 'none') out.tool_choice = choice.type;
    // Anthropic 的 disable_parallel_tool_use ↔ Chat/Responses 的 parallel_tool_calls
    if (choice.disable_parallel_tool_use === true) out.parallel_tool_calls = false;
  }
  // 结构化输出：Anthropic output_config.format → Chat response_format
  if (parsed.output_config && typeof parsed.output_config === 'object' && parsed.output_config.format && typeof parsed.output_config.format === 'object') {
    const f = parsed.output_config.format;
    if (f.type === 'json_schema' && f.schema) {
      out.response_format = { type: 'json_schema', json_schema: { name: f.name || 'response', schema: f.schema, strict: f.strict === true } };
    } else if (f.type === 'json_object') {
      out.response_format = { type: 'json_object' };
    }
  }
  if (Array.isArray(parsed.stop_sequences)) out.stop = parsed.stop_sequences;
  // 思考开关 → Chat 的 reasoning_effort（只认 low/medium/high；adaptive 取 output_config.effort）
  if (parsed.thinking && typeof parsed.thinking === 'object') {
    const t = parsed.thinking;
    let eff = null;
    if (t.type === 'enabled') {
      const budget = Number(t.budget_tokens) || 0;
      eff = budget >= 8192 ? 'high' : budget >= 4096 ? 'medium' : 'low';
    } else if (t.type === 'adaptive') {
      const e = String((parsed.output_config && parsed.output_config.effort) || 'medium').toLowerCase();
      eff = ['low', 'medium', 'high'].includes(e) ? e : 'high';
    } else if (t.type === 'disabled') {
      eff = 'low';
    }
    if (eff) out.reasoning_effort = eff;
  } else if (parsed.output_config && parsed.output_config.effort) {
    const e = String(parsed.output_config.effort).toLowerCase();
    out.reasoning_effort = ['low', 'medium', 'high'].includes(e) ? e : 'high';
  }
  delete out.anthropic_version;
  delete out.stop_sequences;
  return out;
}

function anthropicDocumentToChatBlock(block) {
  const source = block && block.source;
  if (!source || typeof source !== 'object') return null;
  if (source.type === 'text' && typeof source.data === 'string') return { type: 'text', text: source.data };
  const filename = block.title || block.name || undefined;
  if (source.type === 'base64' && source.data && source.media_type) {
    return { type: 'input_file', file_data: `data:${source.media_type};base64,${source.data}`, filename };
  }
  if (source.type === 'url' && source.url) return { type: 'input_file', file_url: source.url, filename };
  return null;
}

function anthropicDocumentIssue(messages) {
  for (const msg of Array.isArray(messages) ? messages : []) {
    for (const block of Array.isArray(msg && msg.content) ? msg.content : []) {
      if (block && block.type === 'document' && !anthropicDocumentToChatBlock(block)) {
        return 'Unsupported Anthropic document source; use base64, text, or URL source';
      }
    }
  }
  return null;
}

function anthropicHasBinaryDocument(messages) {
  return (Array.isArray(messages) ? messages : []).some(msg =>
    Array.isArray(msg && msg.content) && msg.content.some(block =>
      block && block.type === 'document' && block.source && block.source.type !== 'text'
    )
  );
}

function anthropicMessagesToChatMessages(messages) {
  const out = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content == null ? '' : String(msg.content) }];
    const content = [], calls = [], ordered = [];
    const flushContent = () => {
      if (!content.length) return;
      const value = content.length === 1 && content[0].type === 'text' ? content[0].text : content.splice(0);
      ordered.push({ role: 'user', content: value });
      content.length = 0;
    };
    // 工具结果的图片不能丢，但也不能插在 tool 消息中间打断 Chat 要求的「role:tool 紧跟 tool_calls」。
    // 策略：先收集所有 tool 消息，全部 tool 消息之后再补一条 user 消息放图片。
    const pendingToolImages = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') content.push({ type: 'text', text: block.text });
      else if (block.type === 'image' && block.source) {
        const src = block.source;
        if (src.type === 'base64' && src.data) content.push({ type: 'image_url', image_url: { url: `data:${src.media_type || 'image/jpeg'};base64,${src.data}` } });
        else if (src.type === 'url' && src.url) content.push({ type: 'image_url', image_url: { url: src.url } });
      } else if (block.type === 'document') {
        const doc = anthropicDocumentToChatBlock(block);
        if (doc) content.push(doc);
      } else if (block.type === 'tool_use') {
        calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input || {}) } });
      } else if (block.type === 'tool_result') {
        // Chat 要求 role:"tool" 紧跟 assistant.tool_calls：tool 消息先入队，文本类 content 合并到后续 user 消息
        const parts = Array.isArray(block.content) ? block.content : (block.content == null ? [] : [block.content]);
        const textParts = [];
        const imageParts = [];
        for (const p of parts) {
          if (typeof p === 'string') { textParts.push(p); continue; }
          if (!p || typeof p !== 'object') continue;
          if (p.type === 'text' && typeof p.text === 'string') textParts.push(p.text);
          else if (p.type === 'image' && p.source) {
            const src = p.source;
            if (src.type === 'base64' && src.data) imageParts.push({ type: 'image_url', image_url: { url: `data:${src.media_type || 'image/jpeg'};base64,${src.data}` } });
            else if (src.type === 'url' && src.url) imageParts.push({ type: 'image_url', image_url: { url: src.url } });
          }
        }
        let value = textParts.join('\n');
        if (block.is_error === true) value = 'Error: ' + value;
        const toolMsg = { role: 'tool', tool_call_id: block.tool_use_id, content: value };
        ordered.push(toolMsg);
        // 图片暂存，等所有 tool 消息都推完后再作为一条 user 消息补上（不能插在两个 tool 之间）
        if (imageParts.length) pendingToolImages.push(...imageParts);
      }
    }
    if (pendingToolImages.length) {
      ordered.push({ role: 'user', content: [{ type: 'text', text: 'Tool result image(s):' }, ...pendingToolImages] });
    }
    if (msg.role === 'assistant') {
      const value = content.length === 1 && content[0].type === 'text' ? content[0].text : content.length ? content : null;
      if (value !== null || calls.length) out.push({ role: 'assistant', content: value, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      flushContent();
      out.push(...ordered);
    }
  }
  return out;
}

// ---- Anthropic count_tokens 本地估算（该端点绝不转发上游） ----
// 口径：CJK/全角字符 ≈1 token/字，其余 ≈4 字符/token；工具定义按 JSON 文本计。
// Claude 客户端只用它判断上下文占用，10~20% 误差只影响压缩时机，不影响对话正确性。
function estimateTokensFromText(text) {
  if (!text) return 0;
  let wide = 0, narrow = 0;
  for (const ch of String(text)) {
    if (ch.codePointAt(0) >= 0x2e80) wide++;
    else narrow++;
  }
  return wide + Math.ceil(narrow / 4);
}

function estimateAnthropicTokens(payload) {
  if (!payload || typeof payload !== 'object') return 0;
  const texts = [];
  const addContent = (content) => {
    if (typeof content === 'string') { texts.push(content); return; }
    if (Array.isArray(content)) { content.forEach(addContent); return; }
    if (!content || typeof content !== 'object') return;
    if (typeof content.text === 'string') texts.push(content.text);
    if (content.type !== 'text' && (typeof content.content === 'string' || Array.isArray(content.content))) addContent(content.content);
    if (content.type === 'tool_use') texts.push(String(content.name || '') + JSON.stringify(content.input || {}));
    // 图片/文档按固定份量粗估（真实视觉 token 与分辨率相关，这里只求量级正确）
    if (content.type === 'image' || content.type === 'document') texts.push('[binary content]');
  };
  addContent(payload.system);
  if (Array.isArray(payload.messages)) payload.messages.forEach(m => addContent(m && m.content));
  addContent(payload.input); // 客户端若发 Responses 形状，一并计入
  if (Array.isArray(payload.tools)) payload.tools.forEach(t => texts.push(JSON.stringify(t)));
  const tokens = estimateTokensFromText(texts.join('\n'));
  const messageOverhead = Array.isArray(payload.messages) ? payload.messages.length * 4 : 0;
  return tokens + messageOverhead + 8;
}

// Chat messages → Responses input items, including image blocks and function-call history.
function chatMessagesToResponsesInput(messages) {
  const out = [];
  const contentFor = (content) => {
    if (typeof content === 'string') return content;
    if (content === null || content === undefined) return '';
    if (!Array.isArray(content)) return JSON.stringify(content);
    return content.map(b => {
      if (typeof b === 'string') return { type: 'input_text', text: b };
      if (!b || typeof b !== 'object') return null;
      if (b.type === 'text') return { type: 'input_text', text: b.text || '' };
      if (b.type === 'input_text' || b.type === 'input_image' || b.type === 'input_file') return b;
      if (b.type === 'image_url' && b.image_url) return { type: 'input_image', image_url: typeof b.image_url === 'string' ? b.image_url : b.image_url.url, detail: b.image_url.detail };
      return null;
    }).filter(Boolean);
  };
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role;
    if (role === 'tool' || role === 'function') {
      out.push({ type: 'function_call_output', call_id: m.tool_call_id || m.call_id || m.name || '', output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') });
      continue;
    }
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const textContent = contentFor(m.content);
      if (textContent) out.push({ role: 'assistant', content: textContent });
      for (const tc of m.tool_calls) {
        const fn = tc.function || {};
        out.push({ type: 'function_call', call_id: tc.id || fn.call_id || `call_${out.length}`, name: fn.name || tc.name || '', arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}) });
      }
      continue;
    }
    if (role === 'assistant' && m.content === null) continue;
    out.push({ role: role || 'user', content: contentFor(m.content) });
  }
  return out;
}

// Responses SSE reader. It handles LF/CRLF/CR framing, multiple data lines, and UTF-8 split across buffers.
function createSseParser(onEvent, StringDecoderCtor) {
  const decoder = StringDecoderCtor ? new StringDecoderCtor('utf8') : null;
  let line = '', event = '', data = [], skipLF = false;
  const dispatch = () => {
    if (data.length) onEvent({ event: event || 'message', data: data.join('\n') });
    event = ''; data = [];
  };
  const feedText = (text) => {
    for (const ch of text) {
      if (ch === '\r') { processLine(); skipLF = true; continue; }
      if (ch === '\n') { if (skipLF) { skipLF = false; continue; } processLine(); continue; }
      skipLF = false; line += ch;
    }
  };
  const processLine = () => {
    if (!line) { dispatch(); return; }
    if (line[0] === ':') { line = ''; return; }
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? '' : line.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    line = '';
  };
  return {
    push(chunk) { feedText(decoder ? decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) : String(chunk)); },
    end() { if (decoder) feedText(decoder.end()); if (line) processLine(); dispatch(); },
  };
}

function anthropicMessageFromChat(chat, model, id) {
  const choice = chat && chat.choices && chat.choices[0] || {};
  const msg = choice.message || {};
  const content = [];
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
    ? msg.content.map(x => typeof x === 'string' ? x : x && x.text || '').join('') : '';
  if (text) content.push({ type: 'text', text });
  for (const call of msg.tool_calls || []) {
    const fn = call.function || {};
    let input = {};
    try { input = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments || '{}') : fn.arguments || {}; } catch (e) { input = {}; }
    content.push({ type: 'tool_use', id: call.id || `toolu_${content.length}`, name: fn.name || '', input });
  }
  const usage = chat && chat.usage || {};
  // 产出过 tool_calls 一律 tool_use（不少站 tool_calls 也返回 finish_reason=stop）
  const hasToolCalls = !!(msg.tool_calls && msg.tool_calls.length);
  const reason = hasToolCalls ? 'tool_use'
    : choice.finish_reason === 'length' ? 'max_tokens'
    : choice.finish_reason === 'content_filter' ? 'refusal'
    : choice.finish_reason === 'stop_sequence' ? 'stop_sequence' : 'end_turn';
  const u = responsesUsageToAnthropic(usage);
  return {
    id: id || chat.id || `msg_${Date.now().toString(36)}`, type: 'message', role: 'assistant', content,
    model: model || chat.model || '', stop_reason: reason, stop_sequence: null,
    usage: u,
  };
}

function anthropicError(status, message) {
  const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
  return { type: 'error', error: { type, message: String(message || '上游请求失败') } };
}

function responsesUsageToAnthropic(usage) {
  // Chat 的 prompt_tokens 含缓存命中；Anthropic 的 input_tokens 不含 → 必须相减，缓存单列 cache_read_input_tokens
  const u = usage || {};
  const prompt = u.prompt_tokens || 0;
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  const out = { input_tokens: Math.max(0, prompt - cached), output_tokens: u.completion_tokens || 0 };
  if (cached) out.cache_read_input_tokens = cached;
  return out;
}

function fixMessage(msg) {
  if (!msg || typeof msg !== 'object') return { role: 'user', content: String(msg) };
  const fixed = { ...msg };
  if (Array.isArray(fixed.content)) {
    const parts = fixed.content.map(b => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
      return '';
    }).filter(s => s.length > 0);
    if (parts.length > 0 && fixed.content.every(b => typeof b === 'string' || (b && b.type === 'text'))) {
      fixed.content = parts.join('\n');
    }
  }
  // 带 tool_calls 的 assistant 消息 content 按 OpenAI 规范为 null。
  // 早期这里把 null 转成字符串 "null"，上游会把它当成一句正文，多轮工具链容易断。
  if (fixed.content === null || fixed.content === undefined) {
    fixed.content = null;
  } else if (typeof fixed.content !== 'string' && !Array.isArray(fixed.content)) {
    fixed.content = JSON.stringify(fixed.content);
  }
  return fixed;
}

function fixTool(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  if (tool.input_schema && !tool.function) {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema,
      }
    };
  }
  return tool;
}

function isValidCompletion(body) {
  if (!body) return false;
  if (body.includes('"choices":null') || body.includes('"choices":[]')) return false;
  return true;
}

// Responses 协议 usage（input_tokens/output_tokens，可能出现在 response.completed 里）
// → 归一成 Chat 口径，供 recordStreamTokens/悬浮窗 TPS 复用
function parseResponsesUsageFromTail(tail) {
  const s = tail || '';
  // 注意：不要用带 /g 的字面量配合 .match()（返回全部匹配而非捕获组），也避免 test/exec 的 lastIndex 残留
  const pick = (re) => { const m = new RegExp(re.source).exec(s); return m ? Number(m[1]) : 0; };
  const u = {
    prompt_tokens: pick(/"input_tokens"\s*:\s*(\d+)/g),
    completion_tokens: pick(/"output_tokens"\s*:\s*(\d+)/g),
  };
  const cached = pick(/"cached_tokens"\s*:\s*(\d+)/g);
  if (cached) u.prompt_tokens_details = { cached_tokens: cached };
  return (u.prompt_tokens || u.completion_tokens) ? u : null;
}

// ============ 诊断：客户端识别 / 请求 ID ============
// 从入站请求头推断调用方。识别是尽力而为：认不出返回 { name: 'unknown', ua }，不抛错、不影响主流程。
function classifyClient(headers, pathname) {
  const h = headers || {};
  const ua = String(h['user-agent'] || '').slice(0, 100);
  const custom = String(h['x-client-name'] || '').trim().slice(0, 40);
  const origin = String(h['origin'] || h['referer'] || '');
  const sessionId = String(h['x-claude-code-session-id'] || h['x-claude-code-agent-id'] || '').slice(0, 80) || null;
  const low = ua.toLowerCase();
  let name = 'unknown';
  let version = null;
  if (custom) {
    name = custom;
  } else if (/^claude-cli\//.test(low)) {
    name = 'claude-cli';
    version = low.slice('claude-cli/'.length).split(/[\s(]/)[0] || null;
  } else if (low.includes('zcode')) {
    name = 'zcode';
    const m = low.match(/(\d+\.\d+(?:\.\d+)?)/);
    version = m ? m[1] : null;
  } else if (low.includes('electron') && (low.includes('claude') || /claude/i.test(origin))) {
    name = 'claude-desktop';
  } else if (low.includes('openai-node') || low.includes('openai-python') || /^openai\//.test(low)) {
    name = 'openai-sdk';
  } else if (/^curl\//.test(low)) {
    name = 'curl';
  } else if (/^postmanruntime\//.test(low)) {
    name = 'postman';
  } else if (/^python-requests\//.test(low)) {
    name = 'python-requests';
  } else if (/^okhttp\//.test(low)) {
    name = 'okhttp';
  } else if (low.includes('mozilla/5.0')) {
    name = 'browser';
  }
  if (name === 'unknown' && /^\/v1\/(messages|input_messages)/.test(pathname || '')) name = 'anthropic-format-client';
  return { name, version, sessionId, ua: ua || null };
}

function newRequestId() {
  return 'req_' + Math.random().toString(16).slice(2, 8);
}

function newTraceId() {
  let s = '';
  for (let i = 0; i < 32; i++) s += '0123456789abcdef'[Math.floor(Math.random() * 16)];
  return s;
}

// ============ Responses 客户端 → Chat 上游（B9） ============
// Responses 的 input 可以是字符串，也可以是 item 数组（message / function_call / function_call_output / reasoning…）。
// 这里把它归一成 Chat 的 messages，再交给 sanitizeBody 套上目标站模型名。
function responsesInputToChat(parsed) {
  const out = { ...parsed };
  const messages = [];
  const pushMsg = (role, content) => {
    if (content === undefined) return;
    messages.push({ role, content: typeof content === 'string' ? content : content });
  };
  // system / instructions → Chat system 消息
  const sysText = (() => {
    if (typeof parsed.instructions === 'string' && parsed.instructions) return parsed.instructions;
    if (typeof parsed.system === 'string') return parsed.system;
    if (Array.isArray(parsed.system)) return parsed.system.map(b => typeof b === 'string' ? b : (b && b.text) || '').join('\n\n');
    return '';
  })();
  if (sysText) pushMsg('system', sysText);
  const input = parsed.input;
  if (typeof input === 'string') {
    pushMsg('user', input);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') { pushMsg('user', item); continue; }
      if (item.type === 'function_call_output' || item.type === 'function_call_result') {
        // output 可以是字符串，也可以是内容数组（[{type:'input_text',text:'x'}]）→ 数组拼成纯文本，别 JSON.stringify 喂给模型
        let output;
        if (typeof item.output === 'string') output = item.output;
        else if (Array.isArray(item.output)) {
          output = item.output.map(p => typeof p === 'string' ? p : (p && (p.text || p.output_text)) || '').join('\n');
        } else if (item.output == null) output = '';
        else output = JSON.stringify(item.output);
        messages.push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: output });
        continue;
      }
      if (item.type === 'function_call') {
        // 相邻 function_call 合并进同一个 assistant.tool_calls，避免拆成多条 assistant 消息
        const call = { id: item.call_id || item.id || `call_${messages.length}`, type: 'function', function: { name: item.name || '', arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) } };
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) last.tool_calls.push(call);
        else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
        continue;
      }
      if (item.type === 'reasoning') continue; // 思考内容不往 Chat 上游回传（上游不认该字段）
      // Responses input 的 role 可以是 user/assistant/system/developer；system/developer 都归一成 Chat 的 system
      // type:'message' 但缺 role 的 item 按 user 处理（Responses 规范里 message 的 role 可省略默认 user）
      const itemRole = item.role === 'developer' || item.role === 'system' ? 'system'
        : (item.role === 'assistant' ? 'assistant'
        : (item.role === 'user' ? 'user'
        : (item.type === 'message' && item.content != null ? 'user' : null)));
      if (itemRole) {
        const content = item.content;
        // Responses content 块 → Chat 内容块（text / image / 直通）
        if (Array.isArray(content)) {
          const mapped = content.map(part => {
            if (!part || typeof part !== 'object') return null;
            if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') return { type: 'text', text: part.text || '' };
            if (part.type === 'input_image') return { type: 'image_url', image_url: { url: typeof part.image_url === 'string' ? part.image_url : (part.image_url && part.image_url.url) || '' } };
            return null;
          }).filter(Boolean);
          if (mapped.length === 1 && mapped[0].type === 'text') pushMsg(itemRole, mapped[0].text);
          else if (mapped.length) pushMsg(itemRole, mapped);
        } else if (content != null) {
          pushMsg(itemRole, content);
        }
      }
    }
  }
  out.messages = messages;
  delete out.input;
  delete out.instructions;
  // 参数映射：Responses 的 max_output_tokens → Chat 由 sanitizeBody 处理 max_tokens（这里改写成 max_tokens 让下游统一）
  if (parsed.max_output_tokens !== undefined && parsed.max_tokens === undefined) out.max_tokens = parsed.max_output_tokens;
  delete out.max_output_tokens;
  // tools：Responses 扁平 {type:'function',name,parameters} → Chat {type:'function',function:{...}}（fixTool 兼容 input_schema，不认扁平；先转成 input_schema 形式）
  if (Array.isArray(parsed.tools)) {
    out.tools = parsed.tools.map(t => {
      if (t && t.type === 'function' && t.name && !t.function) {
        return { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } };
      }
      return t;
    });
  }
  // tool_choice：Responses {type:'function',name} → Chat {type:'function',function:{name}}
  if (parsed.tool_choice && typeof parsed.tool_choice === 'object' && parsed.tool_choice.type === 'function' && parsed.tool_choice.name && !parsed.tool_choice.function) {
    out.tool_choice = { type: 'function', function: { name: parsed.tool_choice.name } };
  }
  // reasoning.effort → Chat reasoning_effort（Chat 只认 low/medium/high，高档夹到 high）
  if (parsed.reasoning && typeof parsed.reasoning === 'object' && parsed.reasoning.effort) {
    const e = String(parsed.reasoning.effort).toLowerCase();
    out.reasoning_effort = ['low', 'medium', 'high'].includes(e) ? e : 'high';
  }
  // text.format → Chat response_format（结构化输出）
  if (parsed.text && typeof parsed.text === 'object' && parsed.text.format && typeof parsed.text.format === 'object') {
    const f = parsed.text.format;
    if (f.type === 'json_schema' && f.schema) {
      out.response_format = { type: 'json_schema', json_schema: { name: f.name || 'response', schema: f.schema, strict: f.strict === true } };
    } else if (f.type === 'json_object') {
      out.response_format = { type: 'json_object' };
    }
  }
  // previous_response_id 无法映射全量历史 → 明确报错（H7）
  if (parsed.previous_response_id) {
    out.__error = 'previous_response_id is not supported through the proxy; send the full input history instead';
  }
  // Responses 专属字段不发给 Chat 上游（system 已并入 messages，必须删掉避免 sanitizeBody 再前置一遍）
  for (const k of ['reasoning', 'text', 'store', 'include', 'truncation', 'prompt_cache_key', 'previous_response_id', 'max_output_tokens', 'input', 'instructions', 'system']) delete out[k];
  return out;
}

// 非流式 Chat completion JSON → Responses 对象（B9 响应方向）
function chatCompletionToResponses(chat, model) {
  const choice = (chat && chat.choices && chat.choices[0]) || {};
  const msg = choice.message || {};
  const output = [];
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
    ? msg.content.map(x => typeof x === 'string' ? x : (x && x.text) || '').join('') : '';
  if (text) output.push({ type: 'message', id: `msg_${Date.now().toString(36)}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
  for (const call of msg.tool_calls || []) {
    const fn = call.function || {};
    output.push({ type: 'function_call', id: call.id || `call_${output.length}`, call_id: call.id || `call_${output.length}`, name: fn.name || '', arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}) });
  }
  const u = chat && chat.usage || {};
  const status = choice.finish_reason === 'length' ? 'incomplete' : 'completed';
  return {
    id: `resp_${Date.now().toString(36)}`, object: 'response', model: model || chat.model || '', status,
    output,
    usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0, total_tokens: u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0)), input_tokens_details: { cached_tokens: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0 } },
    incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null,
  };
}

module.exports = {
  ANTHROPIC_ONLY_FIELDS,
  RESPONSES_EFFORTS,
  sanitizeBody,
  sanitizeResponsesBody,
  responsesTool,
  normalizeResponsesToolChoice,
  anthropicRequestToChat,
  anthropicDocumentToChatBlock,
  anthropicDocumentIssue,
  anthropicHasBinaryDocument,
  anthropicMessagesToChatMessages,
  estimateTokensFromText,
  estimateAnthropicTokens,
  chatMessagesToResponsesInput,
  createSseParser,
  anthropicMessageFromChat,
  anthropicError,
  responsesUsageToAnthropic,
  fixMessage,
  fixTool,
  isValidCompletion,
  parseResponsesUsageFromTail,
  classifyClient,
  newRequestId,
  newTraceId,
  responsesInputToChat,
  chatCompletionToResponses,
};
