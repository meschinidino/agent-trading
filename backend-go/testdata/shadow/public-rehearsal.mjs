import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { buildApp } from "../../../apps/api/dist/app.js";
import { byMint } from "../../../apps/api/dist/registry.js";

if (!process.argv[2]) throw new Error("Pass the built onda-api binary as the first argument");

globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.equal(url.origin, "https://api.jup.ag");
  switch (url.pathname) {
    case "/price/v3": {
      const mint = url.searchParams.get("ids");
      const token = byMint(mint);
      return token && token.symbol !== "NVDAx"
        ? Response.json({ [mint]: { usdPrice: 101.25, priceChange24h: 2.5 } })
        : new Response(null, { status: 503 });
    }
    case "/tokens/v2/search": {
      const mint = url.searchParams.get("query");
      const token = byMint(mint);
      return token && token.symbol !== "NVDAx"
        ? Response.json([{ id: mint, isVerified: true }])
        : new Response(null, { status: 503 });
    }
    default:
      throw new Error(`Unexpected outbound fetch: ${url.pathname}`);
  }
};

const responseHeaders = [
  "content-type",
  "vary",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "set-cookie",
];

function send(base, method, path, headers) {
  return new Promise((resolveResponse, reject) => {
    const req = request(new URL(path, base), {
      method, headers, agent: false, signal: AbortSignal.timeout(5000),
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString();
        const body = raw && res.headers["content-type"]?.startsWith("application/json")
          ? JSON.parse(raw, (key, value) => {
            if (key !== "live") return value;
            assert.match(value.asOf, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            assert.ok(Number.isFinite(Date.parse(value.asOf)));
            return { ...value, asOf: "<iso timestamp>" };
          })
          : raw;
        resolveResponse({
          status: res.statusCode,
          headers: Object.fromEntries(responseHeaders.flatMap((h) =>
            res.headers[h] === undefined ? [] : [[h, res.headers[h]]])),
          body,
        });
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
    req.end();
  });
}

const dir = await mkdtemp(join(tmpdir(), "onda-public-"));
const { app } = await buildApp(":memory:");
const go = spawn(resolve(process.argv[2]), ["--rehearsal", "--rehearsal-port=0"], {
  cwd: dir,
  env: {
    DATABASE_PATH: join(dir, "must-not-exist.sqlite"),
    PORT: "invalid", MCP_ENABLED: "true", DEMO_MODE_ENABLED: "true", SERVE_WEB: "true",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
const output = createInterface({ input: go.stdout });
let exit;
try {
  exit = once(go, "exit");
  const timeout = AbortSignal.timeout(5000);
  const [line] = await Promise.race([
    once(output, "line", { signal: timeout }),
    exit.then(([code, signal]) => { throw new Error(`Go exited before listening: ${code ?? signal}`); }),
  ]);
  assert.match(line, /^Onda rehearsal: http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  const goBase = line.slice("Onda rehearsal: ".length);
  const nodeBase = await app.listen({ host: "127.0.0.1", port: 0 });
  const origin = "http://localhost:5173";
  const detail = "/api/v1/assets/SPYx";
  const originHeader = { origin };
  const preflight = (method, extra = {}) => ({
    origin, "access-control-request-method": method, ...extra,
  });
  const tests = [
    ["health", "GET", "/health", {}, 200, (r) => {
      assert.equal(r.body.mcpEnabled, false);
      assert.equal(r.body.demoModeEnabled, false);
      assert.equal(r.body.executionEnabled, false);
    }],
    ["health HEAD", "HEAD", "/health", originHeader, 200, (r) => assert.equal(r.body, "")],
    ["catalog", "GET", "/api/v1/assets", originHeader, 200, (r) =>
      assert.deepEqual(r.body.items.map((item) => item.symbol), ["SPYx", "AAPLx", "NVDAx"])],
    ["asset detail", "GET", detail, originHeader, 200, (r) => assert.equal(r.body.live.priceUsd, 101.25)],
    ["asset outage", "GET", "/api/v1/assets/NVDAx", originHeader, 200, (r) => {
      assert.equal(r.body.live.priceUsd, null);
      assert.equal(r.body.live.isVerified, null);
    }],
    ["unknown asset", "GET", "/api/v1/assets/unknown", originHeader, 404, (r) =>
      assert.equal(r.body.error.code, "ASSET_NOT_IN_REGISTRY")],
    ["actual POST rejected", "POST", detail, originHeader, 404],
    ["non-local origin reflected as in Fastify", "GET", detail, { origin: "https://other.test" }, 200],
    ["valid GET preflight", "OPTIONS", detail, preflight("GET", {
      "access-control-request-headers": "authorization, x-csrf-token",
    }), 204, (r) => assert.equal(r.headers["access-control-allow-headers"], "authorization, x-csrf-token")],
    ["valid HEAD preflight", "OPTIONS", "/api/v1/assets", preflight("HEAD"), 204],
    ["POST preflight retains Fastify policy", "OPTIONS", detail, preflight("POST"), 204],
    ["DELETE preflight does not advertise DELETE", "OPTIONS", detail, preflight("DELETE"), 204, (r) =>
      assert.equal(r.headers["access-control-allow-methods"], "GET,HEAD,POST")],
    ["missing preflight origin", "OPTIONS", detail, { "access-control-request-method": "GET" }, 400],
    ["missing preflight method", "OPTIONS", detail, originHeader, 400],
  ];
  for (const [name, method, path, headers, status, check] of tests) {
    const [actual, expected] = await Promise.all([send(goBase, method, path, headers), send(nodeBase, method, path, headers)]);
    assert.equal(actual.status, status, name);
    assert.deepEqual(actual, expected, name);
    check?.(actual);
  }
  for (const [method, path] of [
    ["GET", "/api/v1/me"], ["GET", "/api/v1/events"], ["POST", "/mcp"],
    ["POST", "/api/v1/auth/register"], ["POST", "/api/v1/quotes"], ["GET", "/"],
  ]) {
    assert.equal((await send(goBase, method, path, {})).status, 404, `${method} ${path} outside rehearsal`);
  }
  assert.deepEqual(await readdir(dir), [], "the rehearsal must not create a database or any other files");
  console.log(`${tests.length} public HTTP parity cases passed; non-public routes and filesystem stayed closed.`);
} finally {
  output.close();
  if (go.pid) {
    go.kill();
    await exit;
  }
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
