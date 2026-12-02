
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const ROOT = __dirname;
const HTML_PATH = path.join(ROOT, 'index.html');
const ENV_PATH = path.join(ROOT, '.env');

if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);

    if (match && !Object.prototype.hasOwnProperty.call(process.env, match[1])) {
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

const PORT = Number(process.env.PORT || 3000);
const COZE_API_TOKEN = process.env.COZE_API_TOKEN || '';
const COZE_BOT_ID = process.env.COZE_BOT_ID || '7695248475264434229';
const COZE_API_BASE = (process.env.COZE_API_BASE || 'https://api.coze.com').replace(/\/$/, '');

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;

    req.on('data', chunk => {
      bytes += chunk.length;

      if (bytes > 30000) {
        reject(new Error('Nội dung gửi quá dài.'));
        req.destroy();
        return;
      }

      body += chunk.toString('utf8');
    });

    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        reject(new Error('Dữ liệu gửi lên không hợp lệ.'));
      }
    });

    req.on('error', reject);
  });
}

async function sendToCoze({ question, userId, conversationId }) {
  const endpoint = new URL('/v3/chat', COZE_API_BASE);

  if (conversationId) {
    endpoint.searchParams.set('conversation_id', conversationId);
  }

  console.log('Đang gửi câu hỏi đến Coze...');
  console.log('Bot ID:', COZE_BOT_ID);

  const apiResponse = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${COZE_API_TOKEN}`,
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream'
    },
    body: JSON.stringify({
      bot_id: COZE_BOT_ID,
      user_id: String(userId || 'student-demo').slice(0, 128),
      stream: true,
      auto_save_history: true,
      additional_messages: [
        {
          role: 'user',
          content: question,
          content_type: 'text'
        }
      ]
    })
  });

  if (!apiResponse.ok) {
    const detail = await apiResponse.text().catch(() => '');

    console.error('Coze API HTTP error:', apiResponse.status);
    console.error('Chi tiết:', detail.slice(0, 1500));

    throw new Error(
      `Coze API trả lỗi HTTP ${apiResponse.status}: ${detail.slice(0, 500)}`
    );
  }

  const contentType = apiResponse.headers.get('content-type') || '';
  const rawBody = await apiResponse.text();

  console.log('===== COZE RESPONSE DEBUG =====');
  console.log('HTTP Status:', apiResponse.status);
  console.log('Content-Type:', contentType);
  console.log('Response length:', rawBody.length);

  if (!rawBody.trim()) {
    throw new Error('Coze trả về phản hồi rỗng.');
  }

  let conversation = conversationId || '';
  let chatStatus = '';
  let lastError = '';

  const messages = new Map();
  const answerOrder = [];
  const seenEvents = new Set();

  function saveAnswer(data, eventName) {
    if (
      data.role === 'assistant' &&
      data.type === 'answer' &&
      typeof data.content === 'string'
    ) {
      const id = data.id || `answer-${answerOrder.length}`;

      if (!messages.has(id)) {
        answerOrder.push(id);
      }

      if (eventName === 'conversation.message.completed') {
        messages.set(id, data.content);
      } else {
        messages.set(
          id,
          (messages.get(id) || '') + data.content
        );
      }
    }
  }

  function processEvent(block) {
    if (!block.trim()) return;

    let eventName = '';
    const dataLines = [];

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (!dataLines.length) return;

    const raw = dataLines.join('\n');

    if (raw === '[DONE]' || raw === '"[DONE]"') return;

    let data;

    try {
      data = JSON.parse(raw);
    } catch {
      console.error('SSE JSON parse error:', raw.slice(0, 500));
      return;
    }

    if (eventName) {
      seenEvents.add(eventName);
      console.log('Coze event:', eventName);
    }

    if (data.conversation_id) {
      conversation = data.conversation_id;
    }

    if (data.status) {
      chatStatus = data.status;
    }

    if (eventName === 'error' ||
        eventName === 'conversation.chat.failed') {
      lastError =
        data.msg ||
        data.message ||
        data.last_error?.msg ||
        JSON.stringify(data);

      console.error('Coze stream error:', lastError);
      return;
    }

    if (data.last_error?.msg) {
      lastError = data.last_error.msg;
    }

    if (
      eventName === 'conversation.message.delta' ||
      eventName === 'conversation.message.completed'
    ) {
      saveAnswer(data, eventName);
    }
  }

  // Phân tích phản hồi SSE
  if (contentType.includes('text/event-stream')) {
    const blocks = rawBody.split(/\r\n\r\n|\n\n|\r\r/);

    for (const block of blocks) {
      processEvent(block);
    }
  } else {
    // Nếu Coze trả JSON thay vì SSE
    console.log('Coze trả dữ liệu không phải SSE.');

    try {
      const json = JSON.parse(rawBody);

      console.log('Coze JSON response:', JSON.stringify(json).slice(0, 2500));

      if (json.data) {
        const chatData = json.data;

        if (chatData.conversation_id) {
          conversation = chatData.conversation_id;
        }

        if (chatData.status) {
          chatStatus = chatData.status;
        }

        if (chatData.last_error?.msg) {
          lastError = chatData.last_error.msg;
        }

        if (Array.isArray(chatData.messages)) {
          for (const message of chatData.messages) {
            if (message.type === 'answer' && message.role === 'assistant') {
              const id = message.id || `answer-${answerOrder.length}`;
              answerOrder.push(id);
              messages.set(id, message.content || '');
            }
          }
        }
      }

      if (json.code && json.code !== 0) {
        lastError = json.msg || JSON.stringify(json);
      }
    } catch {
      console.error('Coze raw response:', rawBody.slice(0, 2500));
    }
  }

  const answer = answerOrder
    .map(id => messages.get(id) || '')
    .filter(Boolean)
    .join('\n\n')
    .trim();

  console.log('Các sự kiện nhận được:', [...seenEvents]);
  console.log('Trạng thái:', chatStatus);
  console.log('Độ dài câu trả lời:', answer.length);
  console.log('===== END COZE RESPONSE DEBUG =====');

  if (!answer) {
    if (lastError) {
      throw new Error('Coze báo lỗi: ' + lastError);
    }

    throw new Error(
      'Coze chưa trả về nội dung answer. ' +
      'Hãy kiểm tra COZE RESPONSE DEBUG trong Render Logs.'
    );
  }

  console.log('Đã nhận được câu trả lời từ Coze.');

  return {
    answer,
    conversationId: conversation || undefined
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(
    req.url,
    `http://${req.headers.host || 'localhost'}`
  );

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      configured: Boolean(COZE_API_TOKEN && COZE_BOT_ID),
      missingToken: !COZE_API_TOKEN,
      botIdConfigured: Boolean(COZE_BOT_ID)
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    if (!COZE_API_TOKEN || !COZE_BOT_ID) {
      return sendJson(res, 503, {
        error: 'Chưa cấu hình Coze API. Kiểm tra COZE_API_TOKEN và COZE_BOT_ID trên Render.'
      });
    }

    let payload;

    try {
      payload = await readJson(req);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }

    const question =
      typeof payload.question === 'string'
        ? payload.question.trim()
        : '';

    if (!question) {
      return sendJson(res, 400, { error: 'Vui lòng nhập câu hỏi.' });
    }

    if (question.length > 4000) {
      return sendJson(res, 400, {
        error: 'Câu hỏi quá dài. Vui lòng rút gọn dưới 4.000 ký tự.'
      });
    }

    try {
      const result = await sendToCoze({
        question,
        userId: payload.userId,
        conversationId: payload.conversationId
      });

      return sendJson(res, 200, result);

    } catch (error) {
      console.error('Chat request failed:', error.message);

      return sendJson(res, 502, {
        error: error.message || 'Không kết nối được Coze.'
      });
    }
  }

  if (
    req.method === 'GET' &&
    (url.pathname === '/' || url.pathname === '/index.html')
  ) {
    if (!fs.existsSync(HTML_PATH)) {
      return sendJson(res, 500, {
        error: 'Không tìm thấy index.html.'
      });
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });

    return fs.createReadStream(HTML_PATH).pipe(res);
  }

  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  return sendJson(res, 404, {
    error: 'Không tìm thấy đường dẫn.'
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Trợ lý học vụ CNTT đang chạy tại http://localhost:${PORT}`);

  if (!COZE_API_TOKEN) {
    console.log('CẢNH BÁO: Chưa cấu hình COZE_API_TOKEN.');
  }

  console.log(`Bot ID hiện cấu hình: ${COZE_BOT_ID}`);
});
