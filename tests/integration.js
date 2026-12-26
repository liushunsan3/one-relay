const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const routerSource = path.join(__dirname, '..', 'router.js');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'one-relay-integration-'));
const checks = [];
let mockServer;
let proxyProcess;
let mockPort;
let proxyPort;
let childOutput = '';
const received = [];
let flakyHits = 0;

function pass(label, condition) {
  assert.ok(condition, label);
  checks.push(label);
}

function getPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
}

function frame(type, payload, withEvent = true) {
  return `${withEvent ? `event: ${type}\n` : ''}data: ${JSON.stringify(payload)}\n\n`;
}

function sendBytesSplit(res, text) {
  const bytes = Buffer.from(text, 'utf8');
  const split = Math.max(1, Math.floor(bytes.length / 2));
  res.write(bytes.subarray(0, split));
  setTimeout(() => res.end(bytes.subarray(split)), 2);
}

function responseCompleted(outputText = 'Hello 🌤', status = 'completed') {
  const usage = { input_tokens: 11, input_tokens_details: { cached_tokens: 3 }, output_tokens: 4, total_tokens: 15 };
  const output = [{ type: 'message', id: 'msg_mock', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: outputText, annotations: [] }] }];
  return { type: status === 'incomplete' ? 'response.incomplete' : 'response.completed', response: { id: 'resp_mock', object: 'response', model: 'resp-model', status, output, usage, incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null } };
}

function handleResponses(req, res, body) {
  assert.strictEqual(req.url, '/v1/responses');
  assert.strictEqual(req.headers.authorization, 'Bearer up-resp');
  if (JSON.stringify(body.input).includes('RATE_LIMIT_SENTINEL')) {
    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'PRIVATE_429_BODY_SENTINEL' } }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  if (JSON.stringify(body.input).includes('CANCEL')) {
    res.write(frame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'cancel soon' }, false));
    const timer = setTimeout(() => {
      if (!res.destroyed) sendBytesSplit(res, frame('response.completed', responseCompleted('cancel soon')));
    }, 5000);
    res.once('close', () => clearTimeout(timer));
    return;
  }
  if (JSON.stringify(body.input).includes('DROP')) {
    res.write(frame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'partial' }, false));
    setTimeout(() => res.destroy(), 5);
    return;
  }
  if (JSON.stringify(body.input).includes('RAW_FAIL')) {
    return sendBytesSplit(res, frame('response.failed', { type: 'response.failed', response: { error: { message: 'raw stream failure', type: 'server_error' } } }));
  }
  if (JSON.stringify(body.input).includes('FAIL')) {
    return sendBytesSplit(res, frame('response.failed', { type: 'response.failed', response: { error: { message: 'mock upstream failure', type: 'server_error' } } }));
  }
  if (JSON.stringify(body.input).includes('INCOMPLETE')) {
    return sendBytesSplit(res, frame('response.incomplete', responseCompleted('Partial', 'incomplete')));
  }
  if (JSON.stringify(body.input).includes('CALL_TOOL') && Array.isArray(body.tools) && body.tools.length) {
    const item = { type: 'function_call', id: 'fc_mock', call_id: 'call_mock', name: body.tools[0].name || 'lookup', arguments: '' };
    const wire = frame('response.output_item.added', { type: 'response.output_item.added', item })
      + frame('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: item.id, delta: '{"q":' })
      + frame('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: item.id, delta: '"x"}' })
      + frame('response.output_item.done', { type: 'response.output_item.done', item: { ...item, arguments: '{"q":"x"}' } })
      + frame('response.completed', responseCompleted(''));
    return sendBytesSplit(res, wire);
  }
  // H2 回归：上游发了工具增量、但正文只在 response.completed.output 里
  if (JSON.stringify(body.input).includes('TOOL_PLUS_TEXT_IN_COMPLETED')) {
    const item = { type: 'function_call', id: 'fc_mock2', call_id: 'call_mock2', name: 'lookup', arguments: '{"q":"y"}' };
    const completed = responseCompleted('FALLBACK TEXT');
    completed.response.output.push(item);
    const wire = frame('response.output_item.added', { type: 'response.output_item.added', item })
      + frame('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: item.id, delta: '{"q":"y"}' })
      + frame('response.output_item.done', { type: 'response.output_item.done', item })
      + frame('response.completed', completed);
    return sendBytesSplit(res, wire);
  }
  if (Array.isArray(body.input) && body.input.some(x => x && x.type === 'function_call_output')) {
    return sendBytesSplit(res, frame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'Tool result received.' }, false) + frame('response.completed', responseCompleted('Tool result received.')));
  }
  const outputText = typeof body.input === 'string' ? 'String input kept.' : 'Hello 🌤';
  sendBytesSplit(res, frame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'Hello ' }, false)
    + frame('response.output_text.delta', { type: 'response.output_text.delta', delta: '🌤' }, false)
    + frame('response.completed', responseCompleted(outputText)));
}

function handleChat(req, res, body) {
  assert.strictEqual(req.url, '/v1/chat/completions');
  assert.strictEqual(req.headers.authorization, 'Bearer up-chat');
  received.push({ path: req.url, body });
  const isTool = JSON.stringify(body.messages).includes('CALL_TOOL') && body.tools && body.tools.length;
  // 瞬时 5xx 哨兵：第一次 503，第二次 200——用来验证「同站重试」而不是立刻换站
  if (JSON.stringify(body.messages).includes('FLAKY_503')) {
    flakyHits++;
    if (flakyHits === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: { message: 'mock transient 503' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ id: 'chat_mock', object: 'chat.completion', model: 'chat-model', choices: [{ index: 0, message: { role: 'assistant', content: 'recovered after retry' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }));
  }
  res.writeHead(200, { 'Content-Type': body.stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8' });
  if (!body.stream) {
    return res.end(JSON.stringify({ id: 'chat_mock', object: 'chat.completion', model: 'chat-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Chat JSON' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }));
  }
  if (JSON.stringify(body.messages).includes('DROP')) {
    res.write(`data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`);
    setTimeout(() => res.destroy(), 5);
    return;
  }
  if (isTool) {
    return sendBytesSplit(res,
      `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_chat', type: 'function', function: { name: body.tools[0].name, arguments: '{"q":"x"}' } }] }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`
      + 'data: [DONE]\n\n');
  }
  // 哨兵：usage 与 choices（含内容和 finish_reason）在同一个 chunk 里（B1 回归）
  if (JSON.stringify(body.messages).includes('USAGE_WITH_CHOICE')) {
    return sendBytesSplit(res,
      `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { role: 'assistant', content: 'same ' }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { content: 'chunk' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`
      + 'data: [DONE]\n\n');
  }
  // 哨兵：tool_calls 但 finish_reason=stop（H1 回归）
  if (JSON.stringify(body.messages).includes('TOOL_STOP')) {
    return sendBytesSplit(res,
      `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: 't', arguments: '{"q":1}' } }] }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
      + 'data: [DONE]\n\n');
  }
  // 哨兵：上游发 delta 后直接断流（#1 Responses 客户端不应挂死）
  if (JSON.stringify(body.messages).includes('DROP_AFTER_DELTA')) {
    res.write(`data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`);
    setTimeout(() => res.destroy(), 5);
    return;
  }
  // 哨兵：finish_reason=length（#2 incomplete_details）
  if (JSON.stringify(body.messages).includes('FINISH_LENGTH')) {
    return sendBytesSplit(res,
      `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { role: 'assistant', content: 'cut' }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`
      + 'data: [DONE]\n\n');
  }
  sendBytesSplit(res,
    `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { role: 'assistant', content: 'Chat ' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: { content: 'stream' }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chat_mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    + `data: ${JSON.stringify({ id: 'chat_mock', choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } })}\n\n`
    + 'data: [DONE]\n\n');
}

function request(port, method, pathname, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method, agent: false, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('aborted', () => fail(new Error(`${method} ${pathname} response aborted`)));
      res.on('error', fail);
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    const timer = setTimeout(() => req.destroy(new Error(`${method} ${pathname} timed out`)), 15000);
    const fail = err => { clearTimeout(timer); reject(err); };
    req.on('error', fail);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function requestWithDeclaredLength(port, pathname, headers, length) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'POST', agent: false, headers: { ...headers, 'Content-Length': String(length) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }); });
      res.on('error', fail);
    });
    const timer = setTimeout(() => req.destroy(new Error('oversized request timed out')), 15000);
    const fail = err => { clearTimeout(timer); reject(err); };
    req.on('error', fail);
    req.flushHeaders();
  });
}

function requestWithChunkedOversize(port, pathname, headers, length) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'POST', agent: false, headers });
    const timer = setTimeout(() => req.destroy(new Error('chunked oversized request timed out')), 30000);
    const fail = err => { clearTimeout(timer); reject(err); };
    req.on('error', fail);
    req.on('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.end(Buffer.alloc(length, 0x20));
  });
}

function requestAndCancelAfterData(port, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'POST', agent: false, headers });
    let settled = false;
    const timer = setTimeout(() => req.destroy(new Error('cancelled request timed out')), 15000);
    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    req.on('response', res => {
      res.once('data', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        resolve(res.statusCode);
      });
      res.on('error', () => {});
    });
    req.on('error', fail);
    req.end(JSON.stringify(body));
  });
}

async function waitReady() {
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    if (proxyProcess.exitCode !== null) throw new Error(`proxy exited early (${proxyProcess.exitCode})`);
    try {
      const r = await request(proxyPort, 'GET', '/v1/models', { Authorization: 'Bearer test-key' });
      if (r.status === 200) return;
    } catch (e) {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('proxy did not become ready');
}

async function main() {
  mockServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'resp-model' }, { id: 'chat-model' }] }));
      return;
    }
    let raw = '';
    req.on('data', chunk => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch (e) { res.writeHead(400); res.end('bad json'); return; }
      try {
        if (req.url === '/v1/responses') {
          received.push({ path: req.url, body });
          handleResponses(req, res, body);
        } else if (req.url === '/v1/chat/completions') {
          handleChat(req, res, body);
        } else { res.writeHead(404); res.end('not found'); }
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: e.message } }));
      }
    });
  });
  mockPort = await getPort(mockServer);
  const portReservation = http.createServer();
  proxyPort = await getPort(portReservation);
  await closeServer(portReservation);
  fs.copyFileSync(routerSource, path.join(fixture, 'router.js'));
  fs.copyFileSync(path.join(__dirname, '..', 'protocol.js'), path.join(fixture, 'protocol.js'));
  fs.mkdirSync(path.join(fixture, 'public'));
  const fixtureProviders = [
    { name: 'responses', baseUrl: `http://127.0.0.1:${mockPort}/v1`, key: 'up-resp', models: ['resp-model'], aliases: {}, api: 'responses', enabled: true },
    { name: 'chat', baseUrl: `http://127.0.0.1:${mockPort}/v1`, key: 'up-chat', models: ['chat-model'], aliases: {}, api: 'chat', enabled: true },
  ];
  fs.writeFileSync(path.join(fixture, 'providers.json'), JSON.stringify(fixtureProviders, null, 2));
  fs.writeFileSync(path.join(fixture, 'settings.json'), JSON.stringify({ apiKey: 'test-key', priority: ['responses', 'chat'], smartRouting: false, autoKick: false, probeIntervalMin: 9999, bindLan: true }));
  proxyProcess = spawn(process.execPath, [path.join(fixture, 'router.js')], { cwd: fixture, env: { ...process.env, RP_PORT: String(proxyPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  proxyProcess.stdout.on('data', b => { childOutput = (childOutput + b.toString()).slice(-10000); });
  proxyProcess.stderr.on('data', b => { childOutput = (childOutput + b.toString()).slice(-10000); });
  await waitReady();

  const auth = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };
  const adminStatus = await request(proxyPort, 'GET', '/admin/api/status');
  pass('Loopback admin API accepts local requests without Origin', adminStatus.status === 200);
  pass('bindLan reports the actual LAN listener state', JSON.parse(adminStatus.body).bindLan === true);
  const spoofedV1Host = await request(proxyPort, 'GET', '/v1/models', { Authorization: 'Bearer test-key', Host: `192.0.2.10:${proxyPort}` });
  pass('LAN-bound /v1 client requests are not blocked by admin Host checks', spoofedV1Host.status === 200);
  const lanAdminHost = await request(proxyPort, 'GET', '/admin/api/status', { Host: `192.0.2.10:${proxyPort}` });
  pass('Admin API rejects a non-loopback Host even when bindLan is enabled', lanAdminHost.status === 403);
  const badOrigin = await request(proxyPort, 'GET', '/admin/api/status', { Origin: `http://localhost.attacker.example:${proxyPort}` });
  pass('Admin Origin rejects localhost lookalike domains', badOrigin.status === 403);
  const badPortOrigin = await request(proxyPort, 'GET', '/admin/api/status', { Origin: `http://localhost:${proxyPort + 1}` });
  pass('Admin Origin rejects a different service port', badPortOrigin.status === 403);
  const userInfoOrigin = await request(proxyPort, 'GET', '/admin/api/status', { Origin: `http://attacker@localhost:${proxyPort}` });
  pass('Admin Origin rejects URL userinfo', userInfoOrigin.status === 403);
  const badProbeSetting = await request(proxyPort, 'PUT', '/admin/api/settings', { 'Content-Type': 'application/json' }, { probeIntervalMin: 36000 });
  pass('Settings API rejects timer values above the Node timer bound', badProbeSetting.status === 400);
  const oversized = await requestWithDeclaredLength(proxyPort, '/v1/chat/completions', auth, 20 * 1024 * 1024 + 1);
  pass('Oversized /v1 request is rejected with 413 before buffering', oversized.status === 413 && JSON.parse(oversized.body).error.type === 'request_too_large');
  const chunkedOversized = await requestWithChunkedOversize(proxyPort, '/v1/chat/completions', auth, 20 * 1024 * 1024 + 1);
  pass('Chunked oversized /v1 request is rejected with 413 while streaming in', chunkedOversized.status === 413 && JSON.parse(chunkedOversized.body).error.type === 'request_too_large');

  const direct = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'resp-model', input: 'string prompt', stream: true, store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'high' } });
  pass('Responses streaming returns 200 SSE', direct.status === 200 && (direct.headers['content-type'] || '').includes('text/event-stream'));
  pass('Responses streaming preserves event stream', direct.body.includes('event: response.completed') && direct.body.includes('🌤'));
  const nativeUp = received.findLast(x => x.path === '/v1/responses');
  pass('Responses string input and fields reach upstream', nativeUp.body.input === 'string prompt' && nativeUp.body.store === false && nativeUp.body.include[0] === 'reasoning.encrypted_content' && nativeUp.body.reasoning.effort === 'high' && nativeUp.body.stream === true);
  const privatePrompt = 'PRIVATE_PROMPT_LOG_SENTINEL_84f126';
  await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'resp-model', input: privatePrompt, stream: true });
  pass('Request diagnostics never write prompt text to logs', !childOutput.includes(privatePrompt));
  const private429 = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'RATE_LIMIT_SENTINEL' }], stream: false });
  pass('429 upstream response body is not copied to proxy logs', private429.status === 429 && !childOutput.includes('PRIVATE_429_BODY_SENTINEL'));

  const nativeJson = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'resp-model', input: 'string prompt', stream: false });
  pass('Responses non-streaming request aggregates to response JSON', nativeJson.status === 200 && nativeJson.headers['content-type'].includes('application/json') && JSON.parse(nativeJson.body).object === 'response' && JSON.parse(nativeJson.body).status === 'completed');

  const chatStream = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'say hello' }], stream: true });
  pass('Chat streaming bridges Responses SSE to Chat chunks', chatStream.status === 200 && chatStream.body.includes('chat.completion.chunk') && chatStream.body.includes('Hello ') && chatStream.body.includes('[DONE]'));
  const sentChat = received.findLast(x => x.path === '/v1/responses' && Array.isArray(x.body.input));
  pass('Chat upstream request maps messages and forces Responses stream', sentChat.body.input.some(x => x.role === 'user') && sentChat.body.stream === true);

  const chatJson = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'say hello' }], stream: false });
  if (!chatJson.body) throw new Error(`Chat non-stream response is empty (HTTP ${chatJson.status}, proxyExit=${proxyProcess.exitCode}, signal=${proxyProcess.signalCode}, proxyPort=${proxyPort}, headers=${JSON.stringify(chatJson.headers)}, lastUp=${JSON.stringify(received.at(-1))}, logs=${childOutput.slice(-4000)})`);
  const chatJsonBody = JSON.parse(chatJson.body);
  pass('Chat non-streaming receives JSON completion with usage', chatJson.status === 200 && chatJson.headers['content-type'].includes('application/json') && chatJsonBody.object === 'chat.completion' && chatJsonBody.choices[0].message.content === 'Hello 🌤' && chatJsonBody.usage.prompt_tokens === 11);

  const toolStream = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'CALL_TOOL' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }], stream: true });
  const toolChunks = toolStream.body.split(/\r?\n/).filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
  const toolArgs = toolChunks.flatMap(event => (event.choices || []).flatMap(choice => (choice.delta && choice.delta.tool_calls || []).map(call => call.function && call.function.arguments || ''))).join('');
  pass('Chat tool call streams complete tool_calls arguments and finish reason', toolStream.status === 200 && toolChunks.some(event => event.choices && event.choices[0] && event.choices[0].delta.tool_calls) && toolArgs === '{"q":"x"}' && toolChunks.some(event => event.choices && event.choices[0] && event.choices[0].finish_reason === 'tool_calls'));
  const toolRoundTrip = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'CALL_TOOL' }, { role: 'assistant', tool_calls: [{ id: 'call_mock', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] }, { role: 'tool', tool_call_id: 'call_mock', content: 'found' }], stream: true });
  const roundTripReq = received.findLast(x => x.path === '/v1/responses' && Array.isArray(x.body.input) && x.body.input.some(i => i.type === 'function_call_output'));
  pass('Chat tool result round trip is encoded as function_call_output', !!roundTripReq && roundTripReq.body.input.some(i => i.type === 'function_call_output' && i.output === 'found') && toolRoundTrip.body.includes('Tool result received.'));

  const failed = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'FAIL' }], stream: false });
  pass('Responses failure during Chat aggregation returns clean 502 JSON', failed.status === 502 && failed.headers['content-type'].includes('application/json') && failed.body.includes('mock upstream failure'));
  const failuresBeforeIncomplete = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body).providers.find(p => p.name === 'responses').failures;
  const incomplete = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'INCOMPLETE' }], stream: false });
  pass('Responses incomplete is not reported as normal stop', incomplete.status === 200 && JSON.parse(incomplete.body).choices[0].finish_reason === 'length');
  const afterIncomplete = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  pass('Valid incomplete response does not count as provider transport failure', afterIncomplete.providers.find(p => p.name === 'responses').failures === failuresBeforeIncomplete);
  const failedStream = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'FAIL' }], stream: true });
  const afterFailedStream = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  pass('Failed SSE terminal event increments provider failure health', failedStream.status === 200 && afterFailedStream.providers.find(p => p.name === 'responses').failures > 0);
  await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'restore health' }], stream: true });
  const afterSuccess = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  pass('Completed SSE response resets provider failure health', afterSuccess.providers.find(p => p.name === 'responses').failures === 0);
  const failuresBeforeCancel = afterSuccess.providers.find(p => p.name === 'responses').failures;
  const statsBeforeCancel = JSON.parse((await request(proxyPort, 'GET', '/admin/api/stats?range=today')).body);
  const providerReqsBeforeCancel = statsBeforeCancel.byProvider.responses ? statsBeforeCancel.byProvider.responses.reqs : 0;
  const clientReqsBeforeCancel = statsBeforeCancel.clientReqs;
  const cancelledStatus = await requestAndCancelAfterData(proxyPort, '/v1/chat/completions', auth, { model: 'resp-model', messages: [{ role: 'user', content: 'CANCEL' }], stream: true });
  await new Promise(resolve => setTimeout(resolve, 100));
  const afterCancel = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  const statsAfterCancel = JSON.parse((await request(proxyPort, 'GET', '/admin/api/stats?range=today')).body);
  pass('Client cancellation is recorded neutrally without a provider failure or failed request', cancelledStatus === 200 && afterCancel.providers.find(p => p.name === 'responses').failures === failuresBeforeCancel && (statsAfterCancel.byProvider.responses ? statsAfterCancel.byProvider.responses.reqs : 0) === providerReqsBeforeCancel + 1 && statsAfterCancel.byProvider.responses.fail === (statsBeforeCancel.byProvider.responses ? statsBeforeCancel.byProvider.responses.fail : 0) + 1 && statsAfterCancel.clientReqs === clientReqsBeforeCancel);
  const rawFailed = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'resp-model', input: 'RAW_FAIL', stream: true });
  const afterRawFail = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  pass('Native Responses raw failed terminal increments provider failure health', rawFailed.status === 200 && rawFailed.body.includes('event: response.failed') && afterRawFail.providers.find(p => p.name === 'responses').failures > 0);
  const rawSuccess = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'resp-model', input: 'raw restore', stream: true });
  const afterRawSuccess = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  pass('Native Responses raw completed terminal resets provider failure health', rawSuccess.status === 200 && rawSuccess.body.includes('event: response.completed') && afterRawSuccess.providers.find(p => p.name === 'responses').failures === 0);

  const droppedResponses = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'resp-model', input: 'DROP', stream: true });
  pass('Native Responses closes on upstream disconnect with an error event', droppedResponses.status === 200 && droppedResponses.body.includes('partial') && droppedResponses.body.includes('event: error'));
  const droppedChat = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'chat-model', messages: [{ role: 'user', content: 'DROP' }], stream: true });
  pass('Raw Chat stream closes on upstream disconnect with an error chunk', droppedChat.status === 200 && droppedChat.body.includes('partial') && droppedChat.body.includes('"error"') && droppedChat.body.includes('[DONE]'));

  const claudeAuth = { 'x-api-key': 'test-key', 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' };
  const claudeStream = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 64, stream: true, system: 'Be concise', messages: [{ role: 'user', content: 'hello' }] });
  pass('Anthropic x-api-key auth and Responses stream use Anthropic SSE', claudeStream.status === 200 && claudeStream.headers['content-type'].includes('text/event-stream') && claudeStream.body.includes('event: message_start') && claudeStream.body.includes('event: content_block_delta') && claudeStream.body.includes('event: message_stop'));
  const claudeJson = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hello' }] });
  pass('Anthropic non-stream Responses bridge returns Messages JSON', claudeJson.status === 200 && JSON.parse(claudeJson.body).type === 'message' && JSON.parse(claudeJson.body).content[0].text === 'Hello 🌤');
  const claudeTool = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'CALL_TOOL' }], tools: [{ name: 'lookup', description: 'lookup', input_schema: { type: 'object' } }] });
  pass('Anthropic tool_use stream converts to content blocks', claudeTool.body.includes('"type":"tool_use"') && claudeTool.body.includes('"type":"input_json_delta"') && claudeTool.body.includes('"stop_reason":"tool_use"'));
  const claudeHistory = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 64, stream: true, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'lookup', input: { q: 'x' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'found' }] }] });
  const anthToolReq = received.findLast(x => x.path === '/v1/responses' && Array.isArray(x.body.input) && x.body.input.some(i => i.type === 'function_call_output' && i.call_id === 'tu1'));
  pass('Anthropic tool_use/tool_result history reaches Responses correctly', !!anthToolReq);

  await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'before image' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }, { type: 'text', text: 'after image' }] }] });
  const mixedReq = received.findLast(x => x.path === '/v1/responses' && x.body.input && x.body.input.some(item => item.role === 'user' && Array.isArray(item.content) && item.content.some(part => part.type === 'input_image')));
  const mixedContent = mixedReq && mixedReq.body.input.find(item => item.role === 'user').content;
  pass('Anthropic mixed text/image content preserves block order', !!mixedContent && mixedContent.map(part => part.type).join(',') === 'input_text,input_image,input_text' && mixedContent[0].text === 'before image' && mixedContent[2].text === 'after image');

  await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: [{ type: 'document', title: 'report.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' } }] }] });
  const fileReq = received.findLast(x => x.path === '/v1/responses' && x.body.input && x.body.input.some(item => item.role === 'user' && Array.isArray(item.content) && item.content.some(part => part.type === 'input_file')));
  const inputFile = fileReq && fileReq.body.input.find(item => item.role === 'user').content.find(part => part.type === 'input_file');
  pass('Anthropic base64 document maps to Responses input_file', !!inputFile && inputFile.filename === 'report.pdf' && inputFile.file_data === 'data:application/pdf;base64,JVBERi0x');
  const chatDocument = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'chat-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' } }] }] });
  pass('Anthropic file documents are not silently sent to Chat-only providers', chatDocument.status === 400 && JSON.parse(chatDocument.body).error.message.includes('Responses provider'));
  const invalidDocument = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file-1' } }] }] });
  pass('Unsupported Anthropic document sources return a clear 400', invalidDocument.status === 400 && JSON.parse(invalidDocument.body).error.message.includes('Unsupported Anthropic document source'));

  const claudeChatStream = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'chat-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] });
  pass('Anthropic Messages path converts Chat-only streaming provider response', claudeChatStream.status === 200 && claudeChatStream.body.includes('event: message_start') && claudeChatStream.body.includes('event: message_stop') && !claudeChatStream.body.includes('chat.completion.chunk'));
  const claudeChatEvents = claudeChatStream.body.split(/\r?\n/).filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => { try { return JSON.parse(line.slice(6)); } catch { return null; } }).filter(Boolean);
  const claudeChatUsage = claudeChatEvents.find(event => event.type === 'message_delta')?.usage;
  pass('Anthropic Chat stream preserves usage sent after finish_reason', claudeChatUsage && claudeChatUsage.input_tokens === 7 && claudeChatUsage.output_tokens === 2);
  const claudeChatJson = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'chat-model', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] });
  pass('Anthropic Messages path converts Chat-only non-stream response', claudeChatJson.status === 200 && JSON.parse(claudeChatJson.body).type === 'message' && JSON.parse(claudeChatJson.body).content[0].text === 'Chat JSON');
  const claudeUnauthorized = await request(proxyPort, 'POST', '/v1/messages', { 'x-api-key': 'wrong', 'Content-Type': 'application/json' }, { model: 'resp-model', messages: [] });
  pass('Anthropic unauthorized response uses Anthropic error schema', claudeUnauthorized.status === 401 && JSON.parse(claudeUnauthorized.body).type === 'error' && JSON.parse(claudeUnauthorized.body).error.type === 'authentication_error');

  // Phase 0 回归：usage 与 choices 同 chunk（B1）——内容和 stop_reason 都不能丢
  const sameChunk = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'chat-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'USAGE_WITH_CHOICE' }] });
  pass('Anthropic stream keeps content when usage shares the same chunk', sameChunk.status === 200 && sameChunk.body.includes('same ') && sameChunk.body.includes('chunk') && sameChunk.body.includes('"output_tokens":3'));
  // H1：tool_calls 但 finish_reason=stop → stop_reason 必须是 tool_use
  const toolStop = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'chat-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'TOOL_STOP' }] });
  pass('Anthropic stream stops with tool_use even when upstream finish_reason is stop', toolStop.status === 200 && toolStop.body.includes('"stop_reason":"tool_use"'));
  // B2：Anthropic 专属字段不得泄漏到 Responses 站
  await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 32, stream: true, safeguards: 'x', output_config: { effort: 'max' }, betas: ['b'], top_k: 5, thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: 'hello' }] });
  const leakReq = received.findLast(x => x.path === '/v1/responses');
  pass('Anthropic-only fields are stripped for Responses providers', leakReq && leakReq.body.safeguards === undefined && leakReq.body.output_config === undefined && leakReq.body.betas === undefined && leakReq.body.top_k === undefined && leakReq.body.thinking === undefined && leakReq.body.reasoning && leakReq.body.reasoning.effort === 'max');

  // Phase 2 / B9：Responses 客户端 → Chat 上游全链路（流式/非流式/工具往返/多轮 history）
  const respToChatStream = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'chat-model', input: 'hello', stream: true });
  pass('Responses client → Chat provider streams converted events', respToChatStream.status === 200 && respToChatStream.headers['content-type'].includes('text/event-stream') && respToChatStream.body.includes('event: response.created') && respToChatStream.body.includes('response.output_text.delta') && respToChatStream.body.includes('event: response.completed'));
  const respToChatJson = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'chat-model', input: 'hello', stream: false });
  const respJson = (() => { try { return JSON.parse(respToChatJson.body); } catch (e) { return null; } })();
  pass('Responses client → Chat provider non-stream returns Responses JSON', respToChatJson.status === 200 && respJson && respJson.object === 'response' && respJson.output && respJson.output[0] && respJson.output[0].type === 'message' && respJson.output[0].content[0].text === 'Chat JSON');
  // Responses 工具定义 / tool_choice / 历史 function_call + function_call_output → Chat 上游
  const respTool = await request(proxyPort, 'POST', '/v1/responses', auth, {
    model: 'chat-model', input: 'CALL_TOOL', stream: true,
    tools: [{ type: 'function', name: 'lookup', description: 'd', parameters: { type: 'object' } }],
  });
  const respToolReq = received.findLast(x => x.path === '/v1/chat/completions' && x.body.tools && x.body.tools[0] && x.body.tools[0].function && x.body.tools[0].function.name === 'lookup');
  pass('Responses client tools reach Chat upstream in Chat format', respTool.status === 200 && !!respToolReq && respTool.body.includes('function_call') && respTool.body.includes('event: response.completed'));
  const respHistory = await request(proxyPort, 'POST', '/v1/responses', auth, {
    model: 'chat-model', stream: false,
    input: [
      { role: 'user', content: 'find it' },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'found' },
    ],
  });
  const respHistReq = received.findLast(x => x.path === '/v1/chat/completions' && Array.isArray(x.body.messages) && x.body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_1' && m.content === 'found') && x.body.messages.some(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls[0].id === 'call_1'));
  pass('Responses client history (function_call / function_call_output) maps to Chat messages', respHistory.status === 200 && !!respHistReq);
  const prevResp = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'chat-model', input: 'hi', stream: false, previous_response_id: 'resp_old' });
  pass('previous_response_id returns explicit 400', prevResp.status === 400 && prevResp.body.includes('previous_response_id'));
  // 审计回归 #1：上游 delta 后断流，Responses 客户端必须收到收尾/错误而不是永久挂住
  const dropResp = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'chat-model', input: 'DROP_AFTER_DELTA', stream: true });
  pass('Responses client does not hang when Chat upstream drops mid-stream', dropResp.status === 200 && dropResp.body.includes('partial') && (dropResp.body.includes('event: response.completed') || dropResp.body.includes('event: error')));
  // 审计回归 #2/#3：completed/done 带完整文本与 output，且 id 一致
  const fullResp = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'chat-model', input: 'hello', stream: true });
  const createdEv = fullResp.body.match(/event: response\.created\ndata: (\{.*\})/);
  const completedEv = fullResp.body.match(/event: response\.completed\ndata: (\{.*\})/);
  const doneEv = fullResp.body.match(/event: response\.output_item\.done\ndata: (\{.*\})/);
  let createdJson = null, completedJson = null, doneJson = null;
  try { createdJson = createdEv && JSON.parse(createdEv[1]); completedJson = completedEv && JSON.parse(completedEv[1]); doneJson = doneEv && JSON.parse(doneEv[1]); } catch (e) {}
  pass('Responses stream response.completed carries full output text', !!completedJson && Array.isArray(completedJson.response.output) && completedJson.response.output.some(i => i.type === 'message' && i.content[0].text.includes('Chat ')));
  pass('Responses stream output_item.done carries text and ids match', !!doneJson && doneJson.item.content[0].text.includes('Chat ') && !!createdJson && createdJson.response.id === completedJson.response.id);
  // 审计回归 #2：finish_reason=length → incomplete + incomplete_details
  const lenResp = await request(proxyPort, 'POST', '/v1/responses', auth, { model: 'chat-model', input: 'FINISH_LENGTH', stream: true });
  const lenCompleted = lenResp.body.match(/event: response\.completed\ndata: (\{.*\})/);
  let lenJson = null;
  try { lenJson = lenCompleted && JSON.parse(lenCompleted[1]); } catch (e) {}
  pass('Responses stream marks length-truncated output incomplete', !!lenJson && lenJson.response.status === 'incomplete' && lenJson.response.incomplete_details && lenJson.response.incomplete_details.reason === 'max_output_tokens');
  // 审计回归 #5：H2 兜底——发了工具增量、正文只在 completed.output 里，文本不能丢
  const h2Resp = await request(proxyPort, 'POST', '/v1/messages', claudeAuth, { model: 'resp-model', max_tokens: 64, stream: true, input: 'TOOL_PLUS_TEXT_IN_COMPLETED', messages: [{ role: 'user', content: 'TOOL_PLUS_TEXT_IN_COMPLETED' }] });
  pass('H2 fallback still emits text when tool deltas were seen', h2Resp.status === 200 && h2Resp.body.includes('FALLBACK TEXT') && h2Resp.body.includes('tool_use'));

  // count_tokens：本地估算返回，绝不转发上游（旧行为会 422 或变一次完整生成）
  const ctBefore = received.length;
  const countTokens = await request(proxyPort, 'POST', '/v1/messages/count_tokens', { 'x-api-key': 'test-key', 'Content-Type': 'application/json' }, { model: 'chat-model', messages: [{ role: 'user', content: '你好 world' }] });
  pass('count_tokens is estimated locally without an upstream call', countTokens.status === 200 && JSON.parse(countTokens.body).input_tokens > 0 && received.length === ctBefore);

  // Phase 1 诊断：X-Request-Id 响应头 + 请求历史里的客户端识别与调用详情字段
  const ccHeaders = { 'x-api-key': 'test-key', 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json', 'User-Agent': 'claude-cli/2.1.346 (external)', 'X-Claude-Code-Session-Id': 'sess_diag_1' };
  const diagReq = await request(proxyPort, 'POST', '/v1/messages', ccHeaders, { model: 'chat-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }] });
  const diagStats = JSON.parse((await request(proxyPort, 'GET', '/admin/api/stats')).body);
  const diagHist = diagStats.history.find(h => h.id === diagReq.headers['x-request-id']);
  pass('Response carries X-Request-Id', /^req_[0-9a-f]+$/.test(diagReq.headers['x-request-id'] || ''));
  pass('Request history records client identity and call detail', !!diagHist && diagHist.client && diagHist.client.name === 'claude-cli' && diagHist.client.version === '2.1.346' && diagHist.client.sessionId === 'sess_diag_1' && diagHist.clientProtocol === 'anthropic' && diagHist.upstreamProtocol === 'chat' && diagHist.turns === 2 && diagHist.convert && diagHist.convert.in === 'anthropic' && diagHist.convert.out === 'chat' && typeof diagHist.upstreamMs === 'number' && diagHist.ttft != null && diagHist.finish === 'end_turn');

  // 瞬时 5xx：先同站重试一次，不立刻换站、也不计站点失败
  const flakyBefore = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body).providers.find(p => p.name === 'chat').failures;
  const flakyRes = await request(proxyPort, 'POST', '/v1/chat/completions', auth, { model: 'chat-model', messages: [{ role: 'user', content: 'FLAKY_503' }] });
  const flakyAfter = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body).providers.find(p => p.name === 'chat').failures;
  pass('Transient 5xx retries the same station and recovers', flakyRes.status === 200 && flakyRes.body.includes('recovered after retry') && flakyHits === 2);
  pass('Transient 5xx retry does not count as a provider failure', flakyAfter === flakyBefore);

  fs.writeFileSync(path.join(fixture, 'providers.json'), JSON.stringify([{ name: 'broken', baseUrl: 'http://127.0.0.1', key: 'x' }], null, 2));
  await new Promise(resolve => setTimeout(resolve, 3200));
  const afterBadReload = await request(proxyPort, 'GET', '/v1/models', { Authorization: 'Bearer test-key' });
  pass('Invalid provider hot reload leaves previous runtime configuration active', afterBadReload.status === 200 && JSON.parse(afterBadReload.body).data.some(m => m.id === 'resp-model') && childOutput.includes('热加载失败'));
  fs.writeFileSync(path.join(fixture, 'providers.json'), JSON.stringify(fixtureProviders, null, 2));
  await new Promise(resolve => setTimeout(resolve, 3200));

  const beforeRename = JSON.parse((await request(proxyPort, 'GET', '/admin/api/providers')).body);
  const renamedList = beforeRename.list.map(p => p.name === 'chat' ? { ...p, name: 'chat-renamed' } : p);
  const renameResult = await request(proxyPort, 'PUT', '/admin/api/providers', { 'Content-Type': 'application/json' }, { mtime: beforeRename.mtime, list: renamedList, renames: [{ from: 'chat', to: 'chat-renamed' }] });
  await new Promise(resolve => setTimeout(resolve, 4000));
  const renamedSettings = JSON.parse((await request(proxyPort, 'GET', '/admin/api/settings')).body);
  const renamedStatus = JSON.parse((await request(proxyPort, 'GET', '/admin/api/status')).body);
  pass('Provider rename preserves config and updates routing priority', renameResult.status === 200 && renamedSettings.priority.includes('chat-renamed') && !renamedSettings.priority.includes('chat') && renamedStatus.providers.some(p => p.name === 'chat-renamed'));

  const exceptions = childOutput.match(/未捕获的(?:同步异常|Promise rejection)/g) || [];
  pass('Proxy integration run has no uncaught errors', exceptions.length === 0);
}

main().then(() => {
  console.log(`INTEGRATION_RESULT: ${checks.length}`);
  checks.forEach(label => console.log(`  ✅ ${label}`));
}).catch(err => {
  console.error(`Integration failure after ${checks.length} assertions: ${err.stack || err.message}\nProxy logs:\n${childOutput.slice(-6000)}`);
  if (proxyProcess && proxyProcess.exitCode === null) proxyProcess.kill();
  process.exitCode = 1;
}).finally(async () => {
  if (proxyProcess && proxyProcess.exitCode === null) {
    proxyProcess.kill();
    await new Promise(resolve => proxyProcess.once('close', resolve));
  }
  if (mockServer && mockServer.listening) await closeServer(mockServer).catch(() => {});
  try { fs.rmSync(fixture, { recursive: true, force: true }); } catch (e) {}
});
