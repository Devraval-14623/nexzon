"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createAppServer } = require("../server.js");

async function startTestServer(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexzon-test-"));
  const server = createAppServer({ dataDir, ...options });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return { baseUrl, dataDir };
}

function sameOriginHeaders(baseUrl) {
  return { Origin: baseUrl, "Content-Type": "application/json" };
}

test("serves nonce-protected HTML and security headers", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const response = await fetch(`${baseUrl}/`);
  const html = await response.text();
  const policy = response.headers.get("content-security-policy");
  const nonce = policy.match(/'nonce-([^']+)'/)[1];

  assert.equal(response.status, 200);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.ok(html.includes(`nonce="${nonce}"`));
  assert.equal(html.split(`nonce="${nonce}"`).length - 1, 2);
});

test("serves the supplied Nexzon logo artwork as PNG assets", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const assets = ["nexzon-mark.png", "nexzon-wordmark.png"];

  for (const filename of assets) {
    const response = await fetch(`${baseUrl}/assets/${filename}`);
    const actual = Buffer.from(await response.arrayBuffer());
    const expected = await fs.readFile(path.join(__dirname, "..", "assets", filename));

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
    assert.deepEqual(actual, expected);
  }
});

test("uses Render's public origin and the configured persistent data directory", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexzon-render-test-"));
  const previousEnvironment = {
    DATA_DIR: process.env.DATA_DIR,
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    RENDER_EXTERNAL_URL: process.env.RENDER_EXTERNAL_URL
  };
  process.env.DATA_DIR = dataDir;
  process.env.DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  process.env.RENDER_EXTERNAL_URL = "https://nexzon-app.onrender.com";

  const server = createAppServer();
  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await fs.rm(dataDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${baseUrl}/api/enquiries`, {
    method: "POST",
    headers: {
      Origin: process.env.RENDER_EXTERNAL_URL,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      name: "Render Example",
      contact: "render@example.com",
      service: "Business website",
      details: "Hosted enquiry",
      consent: true
    })
  });
  const saved = await fs.readFile(path.join(dataDir, "enquiries.ndjson"), "utf8");
  const record = JSON.parse(saved.trim());

  assert.equal(response.status, 201);
  assert.equal(record.algorithm, "aes-256-gcm");
  assert.doesNotMatch(saved, /render@example\.com/);
});

test("stores a validated enquiry without storing honeypot submissions", async (t) => {
  const encryptionKey = crypto.randomBytes(32);
  const { baseUrl, dataDir } = await startTestServer(t, { encryptionKey });
  const response = await fetch(`${baseUrl}/api/enquiries`, {
    method: "POST",
    headers: sameOriginHeaders(baseUrl),
    body: JSON.stringify({
      name: "Alex Example",
      contact: "alex@example.com",
      service: "Business website",
      details: "A small business site",
      consent: true,
      website: ""
    })
  });
  const saved = await fs.readFile(path.join(dataDir, "enquiries.ndjson"), "utf8");
  const encryptedRecord = JSON.parse(saved.trim());
  const decipher = crypto.createDecipheriv(
    encryptedRecord.algorithm,
    encryptionKey,
    Buffer.from(encryptedRecord.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(encryptedRecord.tag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedRecord.data, "base64")),
    decipher.final()
  ]).toString("utf8");

  assert.equal(response.status, 201);
  assert.doesNotMatch(saved, /Alex Example|alex@example\.com/);
  assert.match(decrypted, /"name":"Alex Example"/);
  assert.doesNotMatch(decrypted, /"website":/);
});

test("rejects cross-origin and invalid project requests", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const crossOrigin = await fetch(`${baseUrl}/api/enquiries`, {
    method: "POST",
    headers: { Origin: "https://not-nexzon.example", "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  const invalid = await fetch(`${baseUrl}/api/enquiries`, {
    method: "POST",
    headers: sameOriginHeaders(baseUrl),
    body: JSON.stringify({ name: "A", contact: "bad", service: "other", consent: false })
  });

  assert.equal(crossOrigin.status, 403);
  assert.equal(invalid.status, 400);
});

test("answers chat questions without persisting the conversation", async (t) => {
  const { baseUrl, dataDir } = await startTestServer(t);
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: sameOriginHeaders(baseUrl),
    body: JSON.stringify({ message: "How much does a website cost?" })
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.match(result.reply, /pricing depends on the scope/i);
  await assert.rejects(fs.access(path.join(dataDir, "enquiries.ndjson")));
});

test("applies rate limits to public chat requests", async (t) => {
  const { baseUrl } = await startTestServer(t, { chatLimit: 1 });
  const send = () => fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: sameOriginHeaders(baseUrl),
    body: JSON.stringify({ message: "Hello" })
  });

  assert.equal((await send()).status, 200);
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});
