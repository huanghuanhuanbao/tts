import http from 'node:http';

// 优先读取环境变量里的 API_KEY，未设置则使用默认 Key
const API_KEY = process.env.API_KEY || 'tts_AvybmBvrwHdaSZbzMnvJkisajxCwChdOEv';
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';
const DEFAULT_SPEED = 1;
const DEFAULT_VOLUME_GAIN = 2.0; // 默认 2 倍音量放大
const OUTPUT_FORMAT = 'riff-24khz-16bit-mono-pcm';
const SAMPLE_RATE = 24000;
const TOKEN_REFRESH_BEFORE_EXPIRY = 5 * 60;

let tokenInfo = {
  endpoint: null,
  expiredAt: 0,
};

// 常见 OpenAI 声音映射（全小写键名）
const VOICE_MAPPING = {
  alloy: 'zh-CN-XiaoxiaoNeural',
  echo: 'zh-CN-XiaoyiNeural',
  fable: 'zh-CN-YunjianNeural',
  onyx: 'zh-CN-YunxiNeural',        // 阳光男声
  nova: 'zh-CN-YunxiaNeural',       // 少年音
  shimmer: 'zh-CN-YunyangNeural',   // 播音男声
};

// 常见微软音色大小写矫正表
const KNOWN_MS_VOICES = {
  'zh-cn-xiaoxiaoneural': 'zh-CN-XiaoxiaoNeural',
  'zh-cn-xiaoyineural': 'zh-CN-XiaoyiNeural',
  'zh-cn-yunjianneural': 'zh-CN-YunjianNeural',
  'zh-cn-yunxineural': 'zh-CN-YunxiNeural',
  'zh-cn-yunxianeural': 'zh-CN-YunxiaNeural',
  'zh-cn-yunyangneural': 'zh-CN-YunyangNeural',
  'zh-cn-xiaohanneural': 'zh-CN-XiaohanNeural',
  'zh-cn-xiaomengneural': 'zh-CN-XiaomengNeural',
  'zh-cn-xiaochenneural': 'zh-CN-XiaochenNeural',
  'zh-cn-liaoning-xiaobeineural': 'zh-CN-liaoning-XiaobeiNeural',
  'zh-cn-shaanxi-xiaonineural': 'zh-CN-shaanxi-XiaoniNeural',
};

const TTS_PATHS = new Set([
  '/api/speech',
  '/speech',
  '/v1/audio/speech',
  '/api/v1/audio/speech',
]);

const MODEL_PATHS = new Set([
  '/v1/models',
  '/api/v1/models',
]);

async function handler(request) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  if (pathname === '/' || pathname === '/health' || pathname === '/api/health') {
    return jsonResponse({ ok: true, format: 'wav', endpoint: '/v1/audio/speech' });
  }

  if (MODEL_PATHS.has(pathname)) {
    return jsonResponse({
      object: 'list',
      data: [
        { id: 'tts-1', object: 'model', owned_by: 'openai' },
        { id: 'tts-1-hd', object: 'model', owned_by: 'openai' },
      ],
    });
  }

  if (!TTS_PATHS.has(pathname)) {
    return jsonResponse({ error: `Not found: ${pathname}` }, 404);
  }

  if (request.method !== 'GET' && request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const params = await readParams(request, url);
    if (!isAuthorized(request, params)) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const text = params.input || params.text;
    if (!text || !String(text).trim()) {
      return jsonResponse({ error: "Missing 'input' parameter" }, 400);
    }

    const voice = resolveVoice(params);
    console.log(`[TTS Request] Raw params -> voice: "${params.voice}", model: "${params.model}" | Resolved MS Voice -> "${voice}"`);

    const speed = parseNumber(params.speed, DEFAULT_SPEED, 0.25, 2);
    const volumeGain = parseNumber(params.volume, DEFAULT_VOLUME_GAIN, 0.1, 10);

    const wavAudio = await synthesizeSpeechWav(String(text), voice, speed, volumeGain);

    return new Response(wavAudio, {
      status: 200,
      headers: {
        ...corsHeaders(),
        'Content-Type': 'audio/wav',
        'Content-Disposition': 'inline; filename="speech.wav"',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    console.error('[TTS Error]', error.message);
    return jsonResponse({ error: error.message || 'Speech synthesis failed' }, 500);
  }
}

async function readParams(request, url) {
  const params = Object.fromEntries(url.searchParams.entries());

  if (request.method === 'POST') {
    const contentType = request.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const body = await request.json().catch(() => ({}));
      return { ...params, ...body };
    }

    if (contentType.includes('application/x-www-form-urlencoded')) {
      const body = await request.text();
      return { ...params, ...Object.fromEntries(new URLSearchParams(body).entries()) };
    }
  }

  return params;
}

function isAuthorized(request, params) {
  if (!API_KEY) return true;

  const authorization = request.headers.get('authorization') || '';
  const bearerToken = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const headerToken = request.headers.get('x-api-key') || '';
  const queryToken = params.api_key || params.key || '';

  return [bearerToken, headerToken, queryToken].some((token) => token === API_KEY);
}

function resolveVoice(params) {
  let target = '';

  const model = String(params.model || '').trim().toLowerCase();
  if (model && model !== 'tts-1' && model !== 'tts-1-hd') {
    target = params.model;
  }

  const voice = String(params.voice || '').trim();
  if (voice && voice.toLowerCase() !== 'alloy') {
    target = voice;
  } else if (!target && voice) {
    target = voice;
  }

  if (!target) return DEFAULT_VOICE;

  const lower = target.toLowerCase();

  if (VOICE_MAPPING[lower]) {
    return VOICE_MAPPING[lower];
  }

  if (KNOWN_MS_VOICES[lower]) {
    return KNOWN_MS_VOICES[lower];
  }

  return target;
}

function parseNumber(value, fallback, min, max) {
  const number = Number(value ?? fallback);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function speedToRate(speed) {
  return `${speed >= 1 ? '+' : ''}${Math.round((speed - 1) * 100)}%`;
}

async function synthesizeSpeechWav(text, voice, speed, volumeGain) {
  const maxChunkSize = 2000;
  const chunks = [];

  for (let i = 0; i < text.length; i += maxChunkSize) {
    chunks.push(text.slice(i, i + maxChunkSize));
  }

  const pcmChunks = [];
  for (const chunk of chunks) {
    const wavChunk = await synthesizeChunk(chunk, voice, speed);
    if (wavChunk.length > 44) {
      pcmChunks.push(wavChunk.subarray(44));
    }
  }

  const rawPcm = concatUint8Arrays(pcmChunks);
  const amplifiedPcm = amplifyPcm(rawPcm, volumeGain);
  const wavHeader = createWavHeader(amplifiedPcm.length, SAMPLE_RATE, 1, 16);
  return concatUint8Arrays([wavHeader, amplifiedPcm]);
}

function amplifyPcm(pcmBytes, gain) {
  if (gain === 1) return pcmBytes;

  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
  for (let i = 0; i < pcmBytes.byteLength; i += 2) {
    let sample = view.getInt16(i, true);
    sample = Math.round(sample * gain);

    if (sample > 32767) sample = 32767;
    else if (sample < -32768) sample = -32768;

    view.setInt16(i, sample, true);
  }
  return pcmBytes;
}

function createWavHeader(dataLength, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeString(view, 36, 'data');
  view.setUint32(40, dataLength, true);

  return new Uint8Array(buffer);
}

function writeString(view, offset, string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}

async function synthesizeChunk(text, voice, speed) {
  const endpoint = await getEndpoint();
  const response = await fetch(`https://${endpoint.r}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      Authorization: endpoint.t,
      'Content-Type': 'application/ssml+xml',
      'User-Agent': 'okhttp/4.5.0',
      'X-Microsoft-OutputFormat': OUTPUT_FORMAT,
    },
    body: buildSsml(text, voice, speedToRate(speed)),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Microsoft TTS request failed, status: ${response.status}, body: ${errorText.slice(0, 300)}`);
  }

  return new Uint8Array(await response.arrayBuffer());
}

async function getEndpoint() {
  const now = Date.now() / 1000;
  if (tokenInfo.endpoint && tokenInfo.expiredAt && now < tokenInfo.expiredAt - TOKEN_REFRESH_BEFORE_EXPIRY) {
    return tokenInfo.endpoint;
  }

  const endpointUrl = 'https://dev.microsofttranslator.com/apps/endpoint?api-version=1.0';
  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      'Accept-Language': 'zh-Hans',
      'X-ClientVersion': '4.0.530a 5fe1dc6c',
      'X-UserId': '0f04d16a175c411e',
      'X-HomeGeographicRegion': 'zh-Hans-CN',
      'X-ClientTraceId': uuid(),
      'X-MT-Signature': await sign(endpointUrl),
      'User-Agent': 'okhttp/4.5.0',
      'Content-Type': 'application/json; charset=utf-8',
      'Accept-Encoding': 'gzip',
    },
    body: '',
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get Microsoft endpoint, status: ${response.status}, body: ${errorText.slice(0, 300)}`);
  }

  const endpoint = await response.json();
  const payload = JSON.parse(atob(endpoint.t.split('.')[1]));
  tokenInfo = {
    endpoint,
    expiredAt: payload.exp,
  };

  return endpoint;
}

function buildSsml(text, voice, rate) {
  const parts = voice.split('-');
  const locale = parts.length >= 2 ? `${parts[0]}-${parts[1]}` : 'zh-CN';

  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="http://www.w3.org/2001/mstts" xml:lang="${escapeXml(locale)}"><voice name="${escapeXml(voice)}"><prosody rate="${escapeXml(rate)}" volume="+0%">${escapeXml(text)}</prosody></voice></speak>`;
}

async function sign(urlStr) {
  const url = urlStr.split('://')[1];
  const encodedUrl = encodeURIComponent(url);
  const traceId = uuid();
  const formattedDate = dateFormat();
  const bytesToSign = `MSTranslatorAndroidApp${encodedUrl}${formattedDate}${traceId}`.toLowerCase();
  const key = base64ToBytes('oik6PdDdMnOXemTbwvMn9de/h9lFnfBaCWbGMMZqqoSaQaqUOqjVGm5NqsmjcBI1x+sS9ugjB55HEJWRiFXYFw==');
  const signData = await hmacSha256(key, bytesToSign);
  const signBase64 = bytesToBase64(signData);
  return `MSTranslatorAndroidApp::${signBase64}::${formattedDate}::${traceId}`;
}

async function hmacSha256(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: { name: 'SHA-256' } },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data)));
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function dateFormat() {
  return `${new Date().toUTCString().replace('GMT', '').trim()} GMT`.toLowerCase();
}

function uuid() {
  return crypto.randomUUID().replaceAll('-', '');
}

function concatUint8Arrays(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  return result;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
  };
}

// ==========================================
// Node.js 原生 HTTP 服务适配层
// ==========================================
const server = http.createServer(async (req, res) => {
  try {
    const fullUrl = `http://${req.headers.host || 'localhost'}${req.url}`;
    
    // 构造 Web Request
    const requestOptions = {
      method: req.method,
      headers: req.headers,
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      requestOptions.body = Buffer.concat(chunks);
      requestOptions.duplex = 'half';
    }

    const webRequest = new Request(fullUrl, requestOptions);

    // 调用核心处理函数
    const webResponse = await handler(webRequest);

    // 回写状态码和 Headers
    res.statusCode = webResponse.status;
    for (const [key, value] of webResponse.headers.entries()) {
      res.setHeader(key, value);
    }

    // 回写 Response Body
    if (webResponse.body) {
      const buffer = Buffer.from(await webResponse.arrayBuffer());
      res.end(buffer);
    } else {
      res.end();
    }
  } catch (err) {
    console.error('Server Internal Error:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: err.message || 'Internal Server Error' }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[TTS Server] Running on http://${HOST}:${PORT}`);
  console.log(`[TTS Server] Default API_KEY: ${API_KEY}`);
});
