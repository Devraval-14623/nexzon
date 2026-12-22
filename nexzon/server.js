"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");

const SERVICES = new Set([
  "Business website",
  "Online store",
  "Brand and digital design",
  "Custom web experience",
  "Analytics and insights",
  "Website care and improvement",
  "Not sure yet"
]);

const PUBLIC_ASSETS = new Map([
  ["/assets/nexzon-mark.png", { file: "nexzon-mark.png", contentType: "image/png" }],
  ["/assets/nexzon-wordmark.png", { file: "nexzon-wordmark.png", contentType: "image/png" }]
]);

const MAX_BODY_BYTES = 12 * 1024;
const RATE_WINDOW_MS = 15 * 60 * 1000;

function jsonResponse(res, status, payload, headers) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  res.end(JSON.stringify(payload));
}

function cleanText(value) {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

function validateEnquiry(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Send the enquiry as a JSON object." };
  }

  const name = typeof input.name === "string" ? cleanText(input.name) : "";
  const contact = typeof input.contact === "string" ? cleanText(input.contact) : "";
  const service = typeof input.service === "string" ? cleanText(input.service) : "";
  const details = typeof input.details === "string" ? cleanText(input.details) : "";

  if (name.length < 2 || name.length > 80) {
    return { error: "Enter a name between 2 and 80 characters." };
  }
  if (contact.length < 5 || contact.length > 120 || /[\r\n]/.test(contact)) {
    return { error: "Enter a valid email address or phone number." };
  }

  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(contact);
  const phoneDigits = contact.replace(/\D/g, "");
  const isPhone = /^\+?[0-9][0-9 ().-]*$/.test(contact) && phoneDigits.length >= 7 && phoneDigits.length <= 15;
  if (!isEmail && !isPhone) {
    return { error: "Enter a valid email address or phone number." };
  }
  if (!SERVICES.has(service)) {
    return { error: "Choose one of the listed services." };
  }
  if (details.length > 1200) {
    return { error: "Keep project details under 1,200 characters." };
  }
  if (input.consent !== true) {
    return { error: "Consent is required before sending an enquiry." };
  }
  if (typeof input.website === "string" && input.website.trim() !== "") {
    return { error: "The enquiry could not be accepted." };
  }

  return {
    enquiry: {
      createdAt: new Date().toISOString(),
      name,
      contact,
      service,
      details
    }
  };
}

function answerFor(question) {
  const text = question.toLowerCase();
  if (/(price|cost|budget|quote|how much)/.test(text)) {
    return "Project pricing depends on the scope, features and timeline. Share what you need in the enquiry form and Nexzon can prepare a clear proposal before work begins.";
  }
  if (/(store|shop|e-?commerce|sell online|product)/.test(text)) {
    return "Nexzon can help plan an online store, including the customer experience and the features your products need. Use the enquiry form to share what you would like to sell.";
  }
  if (/(service|website|design|brand|analytics|support|maintenance|build)/.test(text)) {
    return "Nexzon offers business websites, online stores, brand and digital design, custom web experiences, analytics, and ongoing website care. Which one sounds closest to your idea?";
  }
  if (/(process|start|begin|prepare|need from me|timeline|how long)/.test(text)) {
    return "Start with your business, audience, goals and any references you like. Nexzon will clarify the scope, agree on milestones, then design, build and refine together.";
  }
  if (/(secure|security|private|privacy|data)/.test(text)) {
    return "Chat messages are processed by this Nexzon server and are not saved. Enquiries are stored on the server for follow-up. For production, use HTTPS, private persistent storage, limited access and a defined retention policy.";
  }
  if (/(hello|hi|hey)/.test(text)) {
    return "Hi! What are you hoping to create? I can help with websites, online stores, design, analytics or project steps.";
  }
  return "I can answer general questions about Nexzon services, project steps, pricing approach and privacy. For something specific, send a project enquiry.";
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Send valid JSON."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function createRateLimiter(limit, windowMs) {
  const requests = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (requests.get(key) || []).filter((time) => now - time < windowMs);
    if (requests.size > 5000) {
      for (const [storedKey, times] of requests) {
        if (times.length === 0 || now - times[times.length - 1] >= windowMs) {
          requests.delete(storedKey);
        }
      }
    }
    if (!requests.has(key) && requests.size >= 5000) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil(windowMs / 1000)) };
    }
    if (recent.length >= limit) {
      requests.set(key, recent);
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000)) };
    }
    recent.push(now);
    requests.set(key, recent);
    return { allowed: true, remaining: limit - recent.length };
  };
}

function splitConfigList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  return [];
}

function createAppServer(options = {}) {
  const root = path.resolve(options.root || __dirname);
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(root, "private-data"));
  const enquiryPath = path.join(dataDir, "enquiries.ndjson");
  const configuredKey = options.encryptionKey || process.env.DATA_ENCRYPTION_KEY || "";
  const encryptionKey = configuredKey
    ? (Buffer.isBuffer(configuredKey) ? configuredKey : Buffer.from(configuredKey, "base64"))
    : null;
  if (encryptionKey && (
    encryptionKey.length !== 32 ||
    (typeof configuredKey === "string" && encryptionKey.toString("base64") !== configuredKey)
  )) {
    throw new Error("DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  const publicOrigin = options.publicOrigin || process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || "";
  const allowedOrigins = new Set(splitConfigList(options.allowedOrigins || process.env.ALLOWED_ORIGINS || ""));
  if (publicOrigin) allowedOrigins.add(publicOrigin);
  const trustedProxyIps = new Set(splitConfigList(options.trustedProxyIps || process.env.TRUSTED_PROXY_IPS || ""));

  const limits = {
    enquiry: createRateLimiter(options.enquiryLimit || 8, options.rateWindowMs || RATE_WINDOW_MS),
    chat: createRateLimiter(options.chatLimit || 30, options.rateWindowMs || RATE_WINDOW_MS)
  };
  let writeQueue = Promise.resolve();

  function setSecurityHeaders(res, nonce, production) {
    res.setHeader("Content-Security-Policy", [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "img-src 'self' data:",
      `style-src 'self' 'nonce-${nonce}'`,
      `script-src 'self' 'nonce-${nonce}'`,
      "connect-src 'self'"
    ].join("; "));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    if (production) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
  }

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (allowedOrigins.size > 0) return allowedOrigins.has(origin);
    const protocol = req.socket.encrypted ? "https" : "http";
    return origin === `${protocol}://${req.headers.host}`;
  }

  function rateLimit(req, res, limiter) {
    let ip = req.socket.remoteAddress || "unknown";
    const normalizedRemoteIp = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
    if (trustedProxyIps.has(ip) || trustedProxyIps.has(normalizedRemoteIp)) {
      const forwardedFor = req.headers["x-forwarded-for"];
      if (typeof forwardedFor === "string") {
        const forwardedIp = forwardedFor.split(",").pop().trim();
        if (net.isIP(forwardedIp)) ip = forwardedIp;
      }
    } else {
      ip = normalizedRemoteIp;
    }
    const result = limiter(ip);
    if (!result.allowed) {
      jsonResponse(res, 429, { error: "Too many requests. Please try again later." }, {
        "Retry-After": String(result.retryAfter)
      });
      return false;
    }
    res.setHeader("RateLimit-Remaining", String(result.remaining));
    return true;
  }

  async function persistEnquiry(enquiry) {
    let serialized = JSON.stringify(enquiry);
    if (encryptionKey) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, iv);
      const ciphertext = Buffer.concat([
        cipher.update(serialized, "utf8"),
        cipher.final()
      ]);
      serialized = JSON.stringify({
        version: 1,
        algorithm: "aes-256-gcm",
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: ciphertext.toString("base64")
      });
    }
    const record = serialized + "\n";
    const write = writeQueue.then(async () => {
      await fs.promises.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.promises.appendFile(enquiryPath, record, { encoding: "utf8", mode: 0o600 });
    });
    writeQueue = write.then(() => undefined, () => undefined);
    await write;
  }

  async function handler(req, res) {
    const nonce = crypto.randomBytes(18).toString("base64");
    const production = process.env.NODE_ENV === "production";
    setSecurityHeaders(res, nonce, production);

    let requestUrl;
    try {
      requestUrl = new URL(req.url, "http://localhost");
    } catch {
      jsonResponse(res, 400, { error: "Invalid request URL." });
      return;
    }

    if (req.method === "GET" && (requestUrl.pathname === "/" || requestUrl.pathname === "/index.html")) {
      try {
        const html = await fs.promises.readFile(path.join(root, "index.html"), "utf8");
        const securedHtml = html.replaceAll("__CSP_NONCE__", nonce);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(securedHtml);
      } catch (error) {
        console.error("Website file could not be read:", error.code || "unknown error");
        jsonResponse(res, 500, { error: "The website is temporarily unavailable." });
      }
      return;
    }

    if (req.method === "GET" && requestUrl.pathname === "/api/health") {
      jsonResponse(res, 200, { status: "ok" });
      return;
    }

    const asset = req.method === "GET" ? PUBLIC_ASSETS.get(requestUrl.pathname) : null;
    if (asset) {
      try {
        const image = await fs.promises.readFile(path.join(root, "assets", asset.file));
        res.writeHead(200, {
          "Content-Type": asset.contentType,
          "Cache-Control": "public, max-age=3600",
          "Content-Length": image.length
        });
        res.end(image);
      } catch (error) {
        console.error("Brand asset could not be read:", error.code || "unknown error");
        jsonResponse(res, 500, { error: "The website is temporarily unavailable." });
      }
      return;
    }

    if (req.method === "POST" && (requestUrl.pathname === "/api/enquiries" || requestUrl.pathname === "/api/chat")) {
      if (!originAllowed(req)) {
        jsonResponse(res, 403, { error: "Request origin is not allowed." });
        return;
      }

      const route = requestUrl.pathname === "/api/enquiries" ? "enquiry" : "chat";
      if (!rateLimit(req, res, limits[route])) return;

      const contentType = req.headers["content-type"] || "";
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        jsonResponse(res, 415, { error: "Content-Type must be application/json." });
        return;
      }

      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (error) {
        jsonResponse(res, error.status || 400, { error: error.status === 413 ? error.message : "Send valid JSON." });
        return;
      }

      if (route === "chat") {
        const message = payload && typeof payload.message === "string" ? cleanText(payload.message) : "";
        if (message.length < 1 || message.length > 300) {
          jsonResponse(res, 400, { error: "Enter a message between 1 and 300 characters." });
          return;
        }
        jsonResponse(res, 200, { reply: answerFor(message) });
        return;
      }

      const validation = validateEnquiry(payload);
      if (validation.error) {
        jsonResponse(res, 400, { error: validation.error });
        return;
      }
      try {
        await persistEnquiry(validation.enquiry);
      } catch (error) {
        console.error("Enquiry storage failed:", error.code || "unknown error");
        jsonResponse(res, 503, { error: "We could not save your enquiry. Please try again later." });
        return;
      }
      jsonResponse(res, 201, { message: "Thanks — your project enquiry has been received." });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      jsonResponse(res, 405, { error: "Method not allowed." });
      return;
    }
    jsonResponse(res, 404, { error: "Not found." });
  }

  const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
    handler(req, res).catch((error) => {
      console.error("Request failed:", error.code || "unexpected error");
      if (res.headersSent) {
        res.destroy();
        return;
      }
      jsonResponse(res, 500, { error: "The request could not be completed." });
    });
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;
  server.maxRequestsPerSocket = 100;
  return server;
}

function createListener() {
  const keyPath = process.env.TLS_KEY_PATH;
  const certPath = process.env.TLS_CERT_PATH;
  const hasKey = Boolean(keyPath);
  const hasCert = Boolean(certPath);
  const trustProxyHttps = process.env.TRUST_PROXY_HTTPS === "true";
  const production = process.env.NODE_ENV === "production";
  const publicOrigin = process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || "";

  if (hasKey !== hasCert) {
    throw new Error("Set both TLS_KEY_PATH and TLS_CERT_PATH to enable HTTPS.");
  }
  if (production && !hasKey && !trustProxyHttps) {
    throw new Error("Production requires TLS certificates or TRUST_PROXY_HTTPS=true behind a trusted HTTPS proxy.");
  }
  if (trustProxyHttps && production && !publicOrigin) {
    throw new Error("Set PUBLIC_ORIGIN or use a host that provides RENDER_EXTERNAL_URL when TLS terminates at a proxy.");
  }
  if (trustProxyHttps && production && !publicOrigin.startsWith("https://")) {
    throw new Error("The public website origin must use HTTPS in production.");
  }
  if (production) {
    const key = Buffer.from(process.env.DATA_ENCRYPTION_KEY || "", "base64");
    if (key.length !== 32) {
      throw new Error("Production requires DATA_ENCRYPTION_KEY to be a base64-encoded 32-byte key.");
    }
  }

  const app = createAppServer();
  if (hasKey) {
    const secureServer = https.createServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      minVersion: "TLSv1.2",
      maxHeaderSize: 16 * 1024
    }, app.listeners("request")[0]);
    secureServer.requestTimeout = 15000;
    secureServer.headersTimeout = 10000;
    secureServer.keepAliveTimeout = 5000;
    secureServer.maxHeadersCount = 100;
    secureServer.maxRequestsPerSocket = 100;
    return secureServer;
  }
  return app;
}

if (require.main === module) {
  try {
    const server = createListener();
    const host = process.env.HOST || "127.0.0.1";
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("PORT must be a valid TCP port.");
    }
    server.listen(port, host, () => {
      console.log(`Nexzon website listening on ${host}:${port}`);
    });
    server.on("error", (error) => {
      console.error("Server failed to start:", error.code || "unknown error");
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createAppServer, validateEnquiry };
