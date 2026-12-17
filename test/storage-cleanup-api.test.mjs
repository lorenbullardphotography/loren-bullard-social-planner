import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setupIsolatedDataDir } from "./fixtures/isolated-data-dir.mjs";

setupIsolatedDataDir();
// server.mjs fills missing variables from the project's .env, which holds the
// real store token; an empty value stops that so this test never reaches the real store.
process.env.BLOB_READ_WRITE_TOKEN = "";
const { handleRequest } = await import("../server.mjs");
const { listAllBlobs } = await import("../lib/storage-cleanup-service.mjs");

function createMockReqRes({ method = "GET", url = "/", headers = {}, body = null }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: "localhost:8787", ...headers };
  const res = {
    statusCode: 200, headers: {}, body: "",
    writeHead(status, headers = {}) { this.statusCode = status; this.headers = { ...this.headers, ...headers }; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(chunk = "") { this.body += chunk; }
  };
  process.nextTick(() => {
    if (body !== null) req.emit("data", typeof body === "string" ? body : JSON.stringify(body));
    req.emit("end");
  });
  return { req, res };
}

async function signIn() {
  const login = createMockReqRes({ method: "POST", url: "/auth/login", body: { login: "Loren", password: "admin" } });
  await handleRequest(login.req, login.res);
  return login.res.headers["set-cookie"]?.split(";")[0] || "";
}

test("GET /api/storage/cleanup requires a signed-in user", async () => {
  const { req, res } = createMockReqRes({ url: "/api/storage/cleanup" });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 401);
});

test("POST /api/storage/cleanup requires a signed-in user", async () => {
  const { req, res } = createMockReqRes({ method: "POST", url: "/api/storage/cleanup", body: { category: "leftovers", ids: [] } });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 401);
});

test("GET /api/storage/cleanup says storage is not connected when there is no store token", async () => {
  const cookie = await signIn();
  const { req, res } = createMockReqRes({ url: "/api/storage/cleanup", headers: { cookie } });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.configured, false);
  assert.equal(data.leftovers.fileCount, 0);
  assert.equal(data.posted.fileCount, 0);
});

test("POST /api/storage/cleanup rejects an unknown category", async () => {
  const cookie = await signIn();
  const { req, res } = createMockReqRes({ method: "POST", url: "/api/storage/cleanup", headers: { cookie }, body: { category: "bogus", ids: [] } });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 400);
});

test("POST /api/storage/cleanup rejects ids that are not a list", async () => {
  const cookie = await signIn();
  const { req, res } = createMockReqRes({ method: "POST", url: "/api/storage/cleanup", headers: { cookie }, body: { category: "leftovers", ids: "planner/a.jpg" } });
  await handleRequest(req, res);
  assert.equal(res.statusCode, 400);
});

test("listAllBlobs reads every page of a long listing", async () => {
  const pages = [
    { blobs: [{ pathname: "planner/a.jpg" }, { pathname: "planner/b.jpg" }], hasMore: true, cursor: "c1" },
    { blobs: [{ pathname: "planner/c.jpg" }], hasMore: false }
  ];
  const seen = [];
  const client = { list: async options => { seen.push(options); return pages[seen.length - 1]; } };
  const blobs = await listAllBlobs(client);
  assert.deepEqual(blobs.map(blob => blob.pathname), ["planner/a.jpg", "planner/b.jpg", "planner/c.jpg"]);
  assert.equal(seen[0].prefix, "planner/");
  assert.equal(seen[1].cursor, "c1");
});
