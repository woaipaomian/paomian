/**
 * ============================================================
 *  server.js —— DeepSeek 对话代理后端
 * ============================================================
 *  运行方式：  node server.js
 *  访问地址：  http://localhost:3001
 *
 *  安全防护（仅针对"虚假请求"和"卡住消耗"，不限制使用量）：
 *    1. 会话 Token：页面加载时发放，请求必须带 token（防脚本伪造）
 *    2. 请求 ID 幂等：同一 requestId 只调一次 DeepSeek（防重复扣费）
 *    3. Single-flight per IP：同 IP 同时只允许一个 pending 请求
 *    4. 客户端断开即中止上游：用户不要了立刻 abort DeepSeek 请求
 *    5. 输入合法性校验：message 长度、history 格式
 * ============================================================
 */

const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");

// ------------------ 配置区 ------------------
const API_KEY = loadApiKey();
const PORT = Number(process.env.PORT) || 3001;
const LOG_DIR = process.env.LOG_DIR || __dirname;
const LOG_FILE = path.join(LOG_DIR, "chat_log.json");

// 安全/性能限制常量
const MAX_BODY_BYTES = 1024 * 1024;        // 请求体最大 1MB
const UPSTREAM_TIMEOUT_MS = 30000;         // DeepSeek 请求超时 30 秒
const MAX_HISTORY_ITEMS = 50;              // /history 接口最多返回 50 条
const MAX_MESSAGE_LENGTH = 5000;           // 单条消息最大 5000 字符
const MAX_HISTORY_CHARS = 20000;           // 历史总字符数上限（约 5-8K token）
const RESULT_CACHE_TTL_MS = 5 * 60 * 1000; // 请求结果缓存 5 分钟（用于幂等）
const MAX_TOKENS_IN_POOL = 100;            // 会话 token 池上限

// 进程级异常兜底
process.on("uncaughtException", (e) => console.error("[uncaught]", e));
process.on("unhandledRejection", (e) => console.error("[unhandled]", e));

/**
 * 加载 DeepSeek API Key（启动时同步读取一次）
 */
function loadApiKey() {
  if (process.env.DEEPSEEK_API_KEY) {
    return process.env.DEEPSEEK_API_KEY.trim();
  }
  const envFile = path.join(__dirname, ".env");
  try {
    const content = fs.readFileSync(envFile, "utf-8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      let value = trimmed.slice(idx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key === "DEEPSEEK_API_KEY" && value) return value;
    }
  } catch (e) {
    // .env 文件不存在时忽略
  }
  console.error("\n错误：未找到 DeepSeek API Key，服务器无法启动。");
  console.error("请配置环境变量 DEEPSEEK_API_KEY 或创建 .env 文件。\n");
  process.exit(1);
}

// ================== 防护 1：会话 Token ==================
// 页面加载时发放，请求必须带 token，脚本拿不到 token 就发不出有效请求
const sessionTokens = new Set(); // 有效 token 集合

function generateToken() {
  const token = crypto.randomBytes(16).toString("hex");
  sessionTokens.add(token);
  // 限制 token 池大小，避免内存泄漏：超出时清空最早的一半
  if (sessionTokens.size > MAX_TOKENS_IN_POOL) {
    const toDelete = Array.from(sessionTokens).slice(0, MAX_TOKENS_IN_POOL / 2);
    toDelete.forEach((t) => sessionTokens.delete(t));
  }
  return token;
}

function isValidToken(token) {
  return typeof token === "string" && sessionTokens.has(token);
}

// ================== 防护 2 & 3：请求幂等 + Single-flight ==================
// pendingRequests: requestId -> Promise<reply>（正在处理中的请求）
// resultCache:     requestId -> { reply, expiresAt }（已完成结果，用于幂等返回）
// pendingByIp:     ip -> requestId（每个 IP 同时只允许一个 pending）
const pendingRequests = new Map();
const resultCache = new Map();
const pendingByIp = new Map();

/** 从 resultCache 取结果，过期则删除并返回 null */
function getCachedResult(requestId) {
  const cached = resultCache.get(requestId);
  if (!cached) return null;
  if (Date.now() > cached.expiresAt) {
    resultCache.delete(requestId);
    return null;
  }
  return cached.reply;
}

/** 保存结果到缓存，5 分钟后过期 */
function cacheResult(requestId, reply) {
  resultCache.set(requestId, {
    reply,
    expiresAt: Date.now() + RESULT_CACHE_TTL_MS,
  });
  // 顺手清理过期缓存，避免无限增长
  if (resultCache.size > 200) {
    const now = Date.now();
    for (const [id, val] of resultCache) {
      if (now > val.expiresAt) resultCache.delete(id);
    }
  }
}

// ================== 日志写入（异步 + 串行化） ==================
let writeQueue = Promise.resolve();

function appendLog(record) {
  writeQueue = writeQueue
    .then(async () => {
      let logs = [];
      try {
        logs = JSON.parse(await fsp.readFile(LOG_FILE, "utf-8"));
      } catch (e) {
        if (e.code !== "ENOENT") {
          console.warn("[warn] chat_log.json 解析失败，将从空数组开始:", e.message);
        }
        logs = [];
      }
      logs.push(record);
      await fsp.mkdir(LOG_DIR, { recursive: true });
      await fsp.writeFile(LOG_FILE, JSON.stringify(logs, null, 2), "utf-8");
    })
    .catch((e) => {
      console.error("[error] appendLog 失败:", e);
    });
  return writeQueue;
}

/**
 * ================== 防护 4：调用 DeepSeek（支持中止） ==================
 * @param {Array} messages - 对话历史
 * @param {AbortSignal} [signal] - 中止信号（客户端断开时触发）
 * @returns {Promise<string>} AI 回复
 */
function requestDeepSeek(messages, signal) {
  return new Promise((resolve, reject) => {
    // 已经中止了就直接拒绝，不浪费请求
    if (signal?.aborted) {
      return reject(new Error("请求已中止"));
    }

    const body = JSON.stringify({
      model: "deepseek-chat",
      messages: messages,
    });

    const req = require("https").request(
      {
        hostname: "api.deepseek.com",
        path: "/chat/completions",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + API_KEY,
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            if (json.choices && json.choices[0]) {
              resolve(json.choices[0].message.content);
            } else {
              const errMsg = json.error ? json.error.message : data;
              const err = new Error(errMsg);
              err.statusCode = res.statusCode;
              reject(err);
            }
          } catch (e) {
            reject(new Error("DeepSeek 返回解析失败: " + data));
          }
        });
      }
    );

    // 超时保护
    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      req.destroy(new Error("DeepSeek API 请求超时（>" + UPSTREAM_TIMEOUT_MS + "ms）"));
    });

    // 客户端断开时立即中止上游请求，避免浪费 token
    if (signal) {
      signal.addEventListener("abort", () => {
        req.destroy(new Error("客户端已断开，中止上游请求"));
      });
    }

    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/** 工具：发送 JSON 响应 */
function sendJson(res, status, obj) {
  // 如果客户端已断开，不再写响应
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

// ================== 防护 5：输入合法性校验 ==================
function validateInput(message, history) {
  if (typeof message !== "string" || !message.trim()) {
    return "message 字段不能为空";
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return `message 超长（>${MAX_MESSAGE_LENGTH} 字符）`;
  }
  if (history !== undefined && !Array.isArray(history)) {
    return "history 必须是数组";
  }
  if (Array.isArray(history)) {
    // 校验每条 history 的格式
    for (const item of history) {
      if (!item || typeof item.role !== "string" || typeof item.content !== "string") {
        return "history 项必须包含 role 和 content 字符串";
      }
      if (item.role !== "user" && item.role !== "assistant") {
        return "history 项的 role 必须是 user 或 assistant";
      }
    }
    // 校验历史总字符数（防止单次请求 token 爆炸）
    const totalChars = history.reduce((sum, item) => sum + item.content.length, 0);
    if (totalChars > MAX_HISTORY_CHARS) {
      return `history 总字符数超限（>${MAX_HISTORY_CHARS}）`;
    }
  }
  return null; // 校验通过
}

// ------------------ 创建本地服务器 ------------------
const server = http.createServer(async (req, res) => {
  console.log(`[req] ${req.method} ${req.url}`);

  // 情况 1：首页（注入会话 Token）
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    try {
      let html = await fsp.readFile(path.join(__dirname, "index.html"), "utf-8");
      // 生成新 token 并注入到 HTML 的 <head> 中，前端通过 window.__SESSION_TOKEN__ 读取
      const token = generateToken();
      html = html.replace(
        "</head>",
        `  <script>window.__SESSION_TOKEN__ = "${token}";</script>\n</head>`
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch (e) {
      sendJson(res, 500, { error: "读取 index.html 失败: " + e.message });
    }
    return;
  }

  // 情况 2：聊天（带所有防护）
  if (req.method === "POST" && req.url === "/chat") {
    const clientIp = req.socket.remoteAddress || "unknown";
    const abortController = new AbortController();

    // 客户端提前断开时触发 abort，立即中止上游 DeepSeek 请求。
    // 注意：必须用 req.complete 区分"正常接收完成"和"中途断开"——
    // Node 的 req.on("close") 在请求体接收完毕时也会触发！
    req.on("close", () => {
      if (!req.complete && !res.writableEnded) {
        console.log("[chat] 客户端提前断开，中止处理");
        abortController.abort();
      }
    });

    let body = "";
    let bodyBytes = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_BODY_BYTES) {
        aborted = true;
        sendJson(res, 413, { error: "请求体过大（>1MB）" });
        req.destroy();
        return;
      }
      body += chunk;
    });

    req.on("end", async () => {
      if (aborted) return;

      let requestId = null;
      try {
        const parsed = JSON.parse(body);
        const { message, history, token, requestId: rid } = parsed;
        requestId = rid;

        // ===== 防护 1：校验会话 Token =====
        if (!isValidToken(token)) {
          console.log("[chat] 拒绝：无效 token");
          return sendJson(res, 403, { error: "无效的会话 token，请刷新页面重试" });
        }

        // ===== 防护 5：输入合法性校验 =====
        const validationError = validateInput(message, history);
        if (validationError) {
          return sendJson(res, 400, { error: validationError });
        }

        // ===== 防护 2：请求 ID 幂等 =====
        if (!requestId || typeof requestId !== "string") {
          return sendJson(res, 400, { error: "缺少 requestId" });
        }
        // 已完成？直接返回缓存结果，不重复调用 DeepSeek
        const cached = getCachedResult(requestId);
        if (cached) {
          console.log("[chat] 命中缓存，返回已有结果 requestId:", requestId);
          return sendJson(res, 200, { reply: cached, cached: true });
        }
        // 正在处理中？返回 202，让客户端等待
        if (pendingRequests.has(requestId)) {
          console.log("[chat] 相同 requestId 正在处理中 requestId:", requestId);
          return sendJson(res, 202, { status: "processing", message: "相同请求正在处理中" });
        }

        // ===== 防护 3：Single-flight per IP =====
        if (pendingByIp.has(clientIp)) {
          console.log("[chat] 拒绝：同 IP 已有 pending 请求 ip:", clientIp);
          return sendJson(res, 409, { error: "上一个请求还在处理中，请稍候" });
        }

        // 标记为 pending
        pendingByIp.set(clientIp, requestId);
        const cleanup = () => {
          pendingRequests.delete(requestId);
          if (pendingByIp.get(clientIp) === requestId) {
            pendingByIp.delete(clientIp);
          }
        };

        try {
          const messages = [...(history || []), { role: "user", content: message }];
          console.log("[chat] 调用 DeepSeek, message:", message.slice(0, 30));

          // 创建 pending Promise 并登记
          const deepseekPromise = requestDeepSeek(messages, abortController.signal);
          pendingRequests.set(requestId, deepseekPromise);

          const reply = await deepseekPromise;
          console.log("[chat] DeepSeek 返回, reply 长度:", reply.length);

          // 缓存结果用于幂等
          cacheResult(requestId, reply);

          // 写入日志
          await appendLog({
            time: new Date().toLocaleString("zh-CN", { hour12: false }),
            user: message,
            assistant: reply,
          });
          console.log("[chat] 日志已写入, 返回响应");
          sendJson(res, 200, { reply });
        } finally {
          cleanup();
        }
      } catch (e) {
        console.error("[chat] 错误:", e.message);
        let status = 500;
        if (e instanceof SyntaxError) status = 400;
        else if (e.statusCode === 401) status = 401;
        else if (e.statusCode === 429) status = 429;
        else if (e.message.includes("超时")) status = 504;
        else if (e.message.includes("中止") || e.message.includes("断开")) status = 499; // 客户端主动关闭
        sendJson(res, status, { error: e.message });
      }
    });
    return;
  }

  // 情况 3：历史记录
  if (req.method === "GET" && req.url === "/history") {
    let logs = [];
    try {
      logs = JSON.parse(await fsp.readFile(LOG_FILE, "utf-8"));
    } catch (e) {
      if (e.code !== "ENOENT") {
        console.warn("[warn] chat_log.json 解析失败:", e.message);
      }
      logs = [];
    }
    sendJson(res, 200, logs.slice(-MAX_HISTORY_ITEMS));
    return;
  }

  // 情况 4：其他路径
  res.writeHead(404);
  res.end("Not Found");
});

// 端口占用友好提示
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`\n错误：端口 ${PORT} 已被占用。`);
    console.error(`请关闭占用进程，或用环境变量换端口：$env:PORT=3002; node server.js\n`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`已启动: http://localhost:${PORT}`);
  console.log(`对话记录将保存到: ${LOG_FILE}`);
  console.log(`安全防护：会话Token + 请求幂等 + Single-flight + 客户端断开中止 + 输入校验`);
});
