import test from "node:test";
import assert from "node:assert/strict";
import { createPlannerRepository } from "../lib/planner-repository.mjs";

function createRecordingSql() {
  const statements = [];
  function sql(strings, ...values) {
    // Reconstruct the SQL text the same way the real `postgres` tagged
    // template would receive it, so assertions can match on plain text.
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? String(values[i]) : ""), "");
    statements.push(text);
    return Promise.resolve([]);
  }
  sql.statements = statements;
  return sql;
}

test("ensureSchema creates all planner row tables", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  await repository.ensureSchema();

  const combined = sql.statements.join("\n---\n");
  for (const table of [
    "planner_assets",
    "planner_ideas",
    "planner_settings",
    "planner_activity",
    "planner_changes",
    "planner_migrations"
  ]) {
    assert.match(
      combined,
      new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`),
      `expected a CREATE TABLE IF NOT EXISTS statement for ${table}`
    );
  }
});

test("ensureSchema creates the active-order and change-feed indexes", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  await repository.ensureSchema();

  const combined = sql.statements.join("\n---\n");

  // Active asset ordering: partial index on (workspace_id, sort_key) where not deleted.
  assert.match(combined, /CREATE INDEX IF NOT EXISTS \w+\s+ON planner_assets\s*\(workspace_id,\s*sort_key\)\s*WHERE deleted_at IS NULL/i);

  // Active ideas: partial index on planner_ideas where not deleted.
  assert.match(combined, /CREATE INDEX IF NOT EXISTS \w+\s+ON planner_ideas\s*\([^)]*\)\s*WHERE deleted_at IS NULL/i);

  // Change feed: index on planner_changes by (workspace_id, sequence).
  assert.match(combined, /CREATE INDEX IF NOT EXISTS \w+\s+ON planner_changes\s*\(workspace_id,\s*sequence\)/i);

  // Activity by workspace/date.
  assert.match(combined, /CREATE INDEX IF NOT EXISTS \w+\s+ON planner_activity\s*\(workspace_id,\s*created_at\)/i);
});

test("ensureSchema never touches the legacy planner_store table", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  await repository.ensureSchema();

  const combined = sql.statements.join("\n---\n");
  assert.doesNotMatch(combined, /planner_store/);
});

test("ensureSchema is idempotent: calling twice issues the same additive statements", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  await repository.ensureSchema();
  const firstRun = [...sql.statements];
  sql.statements.length = 0;
  await repository.ensureSchema();

  assert.deepEqual(sql.statements, firstRun);
  for (const statement of firstRun) {
    assert.ok(
      /IF NOT EXISTS|ENABLE ROW LEVEL SECURITY/.test(statement),
      `expected every schema statement to be additive (IF NOT EXISTS / idempotent RLS enable): ${statement}`
    );
  }
});

test("health() reports schema readiness when Postgres is available", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  const result = await repository.health();
  assert.equal(result.rowSchemaReady, true);
  assert.equal(result.available, true);
});

test("health() memoizes schema readiness: DDL is only issued once across repeated calls", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  const first = await repository.health();
  assert.equal(first.rowSchemaReady, true);
  const statementCountAfterFirstCall = sql.statements.length;
  assert.ok(statementCountAfterFirstCall > 0, "expected the first health() call to run the schema DDL");

  const second = await repository.health();
  assert.equal(second.rowSchemaReady, true);
  assert.equal(
    sql.statements.length,
    statementCountAfterFirstCall,
    "expected the second health() call to skip re-running the DDL batch"
  );

  const third = await repository.health();
  assert.equal(third.rowSchemaReady, true);
  assert.equal(
    sql.statements.length,
    statementCountAfterFirstCall,
    "expected a third health() call to still skip re-running the DDL batch"
  );
});

test("ensureSchema() called directly still re-runs the DDL batch even after health() has memoized readiness", async () => {
  const sql = createRecordingSql();
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  await repository.health();
  const statementCountAfterHealth = sql.statements.length;

  // ensureSchema() itself stays callable and idempotent on its own for
  // explicit/repeated invocation (later tasks may call it directly) — only
  // health()'s implicit re-running of DDL on every call is memoized.
  await repository.ensureSchema();
  assert.equal(sql.statements.length, statementCountAfterHealth * 2);
});

test("createPlannerRepository requires a real sql client and never falls back silently", () => {
  assert.throws(() => createPlannerRepository({ sql: null, workspaceId: "default" }));
});

test("health() returns a safe service-unavailable result instead of throwing when Postgres errors", async () => {
  async function failingSql() {
    throw new Error("connection refused");
  }
  const repository = createPlannerRepository({ sql: failingSql, workspaceId: "default" });

  const result = await repository.health();
  assert.equal(result.available, false);
  assert.equal(result.rowSchemaReady, false);
});

test("listRecentlyDeleted returns the data of recently soft-deleted assets and ideas", async () => {
  const statements = [];
  function sql(strings, ...values) {
    const text = strings.join("?");
    statements.push({ text, values });
    if (/FROM planner_assets/.test(text)) return Promise.resolve([{ data: { id: "a1", image: "https://x.public.blob.vercel-storage.com/planner/a.jpg" } }]);
    if (/FROM planner_ideas/.test(text)) return Promise.resolve([{ data: { id: "i1" } }]);
    return Promise.resolve([]);
  }
  const repository = createPlannerRepository({ sql, workspaceId: "default" });

  const result = await repository.listRecentlyDeleted({ days: 30 });

  assert.deepEqual(result, { assets: [{ id: "a1", image: "https://x.public.blob.vercel-storage.com/planner/a.jpg" }], ideas: [{ id: "i1" }] });
  const assetQuery = statements.find(item => /FROM planner_assets/.test(item.text));
  const ideaQuery = statements.find(item => /FROM planner_ideas/.test(item.text));
  assert.match(assetQuery.text, /deleted_at IS NOT NULL/);
  assert.match(ideaQuery.text, /deleted_at IS NOT NULL/);
  assert.ok(assetQuery.values.includes(30), "the day window is a query parameter");
});
