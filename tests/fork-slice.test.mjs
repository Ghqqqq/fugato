import "./test-environment.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDir } from "./helpers.mjs";
import { resolveClaudeSessionPath, sliceClaudeTranscript, snapshotClaudeSession, parseClaudeTranscript } from "../plugins/codex/scripts/lib/claude-session-transfer.mjs";
import { claudeSnapshotFile, recordClaudeTranscript } from "../plugins/codex/scripts/lib/claude-memory.mjs";
import { fullReport } from "../plugins/codex/scripts/lib/job-runtime.mjs";

const row = (type, uuid, parentUuid, extra = {}) => ({ type, uuid, parentUuid,
  isSidechain: false, sessionId: "synthetic-session", cwd: "/synthetic/repo", ...extra });
const message = (type, uuid, parentUuid, content, extra = {}) => row(type, uuid, parentUuid,
  { message: { role: type, content }, ...extra });
const boundary = (uuid = "boundary") => row("system", uuid, null, { subtype: "compact_boundary",
  logicalParentUuid: "old-turn", compactMetadata: { trigger: "auto", preservedSegment: { headUuid: "old-turn" } } });
const summary = (parent = "boundary") => message("user", "summary", parent, "Synthetic compact summary.", { isCompactSummary: true });
const lines = entries => entries.map(entry => JSON.stringify(entry));
const bytes = output => Buffer.byteLength(output.length ? output.join("\n") + "\n" : "");
function inspect(result, budget = 2 * 1024 * 1024) {
  const parsed = result.lines.map(line => JSON.parse(line)), seen = new Set();
  assert.equal(result.meta.slicedBytes, bytes(result.lines));
  assert.ok(result.meta.slicedBytes <= budget);
  for (const [index, entry] of parsed.entries()) {
    if (index === 0) assert.equal(entry.parentUuid, null);
    else assert.ok(seen.has(entry.parentUuid), `${entry.uuid} has an unresolved parent`);
    seen.add(entry.uuid);
    assert.equal(entry.sessionId, "synthetic-session");
    assert.equal(entry.cwd, "/synthetic/repo");
  }
  return parsed;
}

test("fork slices retain the latest compact summary, filter private entries and trim tool payloads", () => {
  const output = "界".repeat(6000), image = { type: "image", source: { type: "base64", data: "A".repeat(18000) } };
  const source = lines([
    boundary("old"), message("user", "old-turn", "old", "Old context"), boundary(),
    row("attachment", "attachment", "boundary"), summary("attachment"),
    message("assistant", "thinking", "summary", [{ type: "thinking", thinking: "private" }]),
    message("assistant", "call", "thinking", [{ type: "redacted_thinking", data: "private" }, { type: "tool_use", id: "tool", name: "Synthetic", input: {} }]),
    message("user", "result", "call", [{ type: "tool_result", tool_use_id: "tool", content: output }, image], { toolUseResult: { stdout: output } }),
    { ...boundary("side"), isSidechain: true }
  ]);
  const original = [...source], result = sliceClaudeTranscript(source), parsed = inspect(result);
  assert.equal(parseClaudeTranscript(source.join("\n")).length, source.length);
  assert.equal(result.meta.droppedEntries, source.length - result.lines.length);
  assert.deepEqual(fullReport({}, { request: { forkSlice: result.meta } }).forkSlice, result.meta);
  assert.deepEqual(source, original);
  assert.deepEqual(parsed.map(entry => entry.uuid), ["boundary", "summary", "call", "result"]);
  assert.deepEqual(parsed[0], boundary());
  assert.equal(parsed[1].isCompactSummary, true);
  assert.equal(parsed[2].message.content.length, 1);
  assert.equal(parsed[3].message.content[0].tool_use_id, "tool");
  assert.equal(result.meta.trimmedToolResults, 2);
  assert.equal(result.meta.trimmedImages, 1);
  assert.doesNotMatch(result.lines.join("\n"), /private|AAAAAAAAAA/);
  assert.ok(!result.lines.join("\n").includes(output));
  const small = { type: "tool_result", tool_use_id: "small", content: "Unchanged" };
  const nested = sliceClaudeTranscript(lines([
    message("assistant", "call", null, ["image", "small"].map(id => ({ type: "tool_use", id, name: "Synthetic", input: {} }))),
    message("user", "result", "call", [{ type: "tool_result", tool_use_id: "image", content: [image] }, small])
  ]));
  assert.equal(nested.meta.trimmedImages, 1);
  assert.deepEqual(inspect(nested)[1].message.content[1], small);
  assert.doesNotMatch(nested.lines.join("\n"), /AAAAAAAAAA/);
});

test("fork ancestry repair handles discarded branches, forward references, cycles and replayed identities", () => {
  const root = message("user", "root", null, "Root"), answer = message("assistant", "answer", "root", "Answer");
  const cases = [
    { source: [root, answer, row("attachment", "bridge", "root"), message("user", "child", "bridge", "Child")], parents: [null, "root", "root"] },
    { source: [root, row("attachment", "bridge", "future"), message("user", "early", "bridge", "Early"),
      message("assistant", "future", "root", "Future"), message("user", "late", "bridge", "Late")], parents: [null, "root", "root", "future"] },
    { source: [root, row("attachment", "a", "b"), row("attachment", "b", "a"), message("user", "child", "a", "Child"),
      message("user", "orphan", "missing", "Orphan")], parents: [null, "root", "child"] },
    { source: [root, answer, Object.fromEntries(Object.entries(root).reverse())], parents: [null, "root"] }
  ];
  for (const { source, parents } of cases) {
    assert.deepEqual(inspect(sliceClaudeTranscript(lines(source))).map(entry => entry.parentUuid), parents);
  }
  const conflict = [root, answer, message("user", "root", "answer", "Changed root"), message("assistant", "latest", "root", "Newest")];
  const parsed = sliceClaudeTranscript(lines(conflict)).lines.map(JSON.parse), seen = new Set();
  assert.deepEqual(parsed.map(entry => entry.message), conflict.map(entry => entry.message));
  for (const entry of parsed) {
    assert.ok(entry.parentUuid === null || seen.has(entry.parentUuid));
    assert.notEqual(entry.parentUuid, entry.uuid);
    assert.notEqual(entry.parentUuid, "root");
    seen.add(entry.uuid);
  }
  const oversized = "u".repeat(16 * 1024), hugeRoot = { ...root, uuid: oversized };
  const repaired = sliceClaudeTranscript(lines([hugeRoot, ...Array.from({ length: 16 }, () => ({ type: "user", parentUuid: "missing", message: { content: "Child" } }))]));
  assert.ok(repaired.meta.slicedBytes <= repaired.meta.sourceBytes);
  assert.ok(repaired.lines.slice(1).map(JSON.parse).every(entry => entry.parentUuid === null));
  const shared = [boundary(), summary()];
  for (let i = 0; i < 128; i++) shared.push(row("attachment", `attachment-${i}`, i ? `attachment-${i - 1}` : "summary"));
  for (let i = 0; i < 128; i++) shared.push(message("user", `sibling-${i}`, "attachment-127", "Sibling"));
  const capped = inspect(sliceClaudeTranscript(lines(shared), { budgetBytes: 2048 }), 2048);
  assert.equal(capped.at(-1).uuid, "sibling-127");
  assert.ok(capped.slice(2).every(entry => entry.parentUuid === "summary"));
});

test("fork byte caps keep newest context and complete tool exchanges, never orphan blocks", () => {
  const call = id => ({ type: "tool_use", id, name: "Synthetic", input: {} });
  const result = id => ({ type: "tool_result", tool_use_id: id, content: "Done" });
  const source = [boundary(), summary(), message("user", "old", "summary", "x".repeat(5000)),
    message("assistant", "a", "old", [call("a")]), message("assistant", "b", "a", [call("b")]),
    message("user", "results", "b", [result("a"), result("b")]), message("assistant", "reply", "results", "Newest")];
  for (const expected of [
    [source[0], source[1], { ...source[3], parentUuid: "summary" }, ...source.slice(4)],
    [source[0], source[1], { ...source.at(-1), parentUuid: "summary" }]
  ]) {
    const budgetBytes = bytes(lines(expected)), sliced = sliceClaudeTranscript(lines(source), { budgetBytes });
    assert.deepEqual(inspect(sliced, budgetBytes), expected);
    assert.equal(sliced.meta.tailCapped, true);
  }
  const oversized = [boundary(), summary(), message("assistant", "write", "summary", [{ ...call("write"), input: { content: "x".repeat(2 * 1024 * 1024) } }]),
    message("user", "result", "write", [result("write")]), message("assistant", "reply", "result", "Newest")];
  assert.deepEqual(inspect(sliceClaudeTranscript(lines(oversized))).map(entry => entry.uuid), ["boundary", "summary", "reply"]);
  const unpaired = [message("assistant", "old", null, [call("old")]), boundary(), summary(),
    message("user", "mixed", "summary", [result("old"), { type: "text", text: "Keep" }]),
    message("assistant", "side", "mixed", [call("side")], { isSidechain: true }), message("user", "orphan", "side", [result("side")])];
  const filtered = inspect(sliceClaudeTranscript(lines(unpaired)));
  assert.deepEqual(filtered.map(entry => entry.uuid), ["boundary", "summary", "mixed"]);
  assert.deepEqual(filtered.at(-1).message.content, [{ type: "text", text: "Keep" }]);
  const latest = message("assistant", "latest", "a-very-long-previous-uuid", "Recent");
  const expected = [{ ...latest, parentUuid: null }], budgetBytes = bytes(lines(expected));
  assert.deepEqual(inspect(sliceClaudeTranscript(lines([message("user", "a-very-long-previous-uuid", null, "x".repeat(4000)), latest]), { budgetBytes }), budgetBytes), expected);
  const parentless = { type: "user", message: { content: "Newest" } }, budget = bytes(lines([parentless]));
  assert.deepEqual(sliceClaudeTranscript(lines([{ ...parentless, message: { content: "x".repeat(1000) } }, parentless]), { budgetBytes: budget }).lines, lines([parentless]));
  const info = row("system", "info", "boundary", { subtype: "informational", content: "Status" });
  const ordered = [boundary(), info, summary("info"), message("user", "old", "summary", "x".repeat(4000)), message("assistant", "latest", "old", "Recent")];
  const pinned = [ordered[0], info, ordered[2], { ...ordered.at(-1), parentUuid: "summary" }], cap = bytes(lines(pinned));
  assert.deepEqual(inspect(sliceClaudeTranscript(lines(ordered), { budgetBytes: cap }), cap), pinned);
  const raw = lines([message("user", "u", null, "界"), message("assistant", "a", "u", "Answer")]).join("\r\n");
  assert.equal(sliceClaudeTranscript(raw).meta.sourceBytes, Buffer.byteLength(raw));
  for (const [input, options] of [[['{"type":'], {}], [["null"], {}], [[], { budgetBytes: 0 }], [lines([boundary(), summary()]), { budgetBytes: 100 }]]) {
    assert.throws(() => sliceClaudeTranscript(input, options));
  }

  // Falls back to an older complete exchange or note after repaired-size eviction.
  const pairEntries = [
    { type: "assistant", uuid: "12345678-1234-1234-1234-123456789001", parentUuid: null, message: { content: [{ type: "tool_use", id: "sample" }] } },
    { type: "user", uuid: "12345678-1234-1234-1234-123456789002", parentUuid: "12345678-1234-1234-1234-123456789001",
      message: { content: [{ type: "tool_result", tool_use_id: "sample", content: "Done" }] } }
  ];
  const newestLarge = { type: "assistant", uuid: "12345678-1234-1234-1234-123456789003", parentUuid: null, message: { content: "A".repeat(600) } };
  const exactBudget = Buffer.byteLength(JSON.stringify(newestLarge));
  const fallbackLines = lines([...pairEntries, newestLarge]);
  const fallbackSliced = sliceClaudeTranscript(fallbackLines, { budgetBytes: exactBudget });
  assert.deepEqual(fallbackSliced.lines.map(JSON.parse), pairEntries);
  assert.equal(fallbackSliced.meta.droppedEntries, 1);
  assert.equal(fallbackSliced.meta.slicedBytes, bytes(fallbackSliced.lines));
  assert.deepEqual(sliceClaudeTranscript(fallbackLines, { budgetBytes: exactBudget + 1 }).lines.map(JSON.parse), [newestLarge]);
  const note = { type: "system" }, pairedLines = lines(pairEntries);
  const pairBudget = bytes(pairedLines) - 1;
  assert.deepEqual(sliceClaudeTranscript([JSON.stringify(note), ...pairedLines], { budgetBytes: pairBudget }).lines.map(JSON.parse), [note]);
});

test("fork snapshots preserve source identity and private staging, ignore later appends and clean up failed reads", t => {
  const home = makeTempDir("fork-slice-"), project = path.join(home, ".claude", "projects", "synthetic");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sourcePath = path.join(project, "synthetic-session.jsonl"), source = lines([boundary(), summary()]).join("\n") + "\n";
  fs.writeFileSync(sourcePath, source);
  const read = fs.readSync; let appended = false;
  t.mock.method(fs, "readSync", (...args) => {
    if (!appended) { appended = true; fs.appendFileSync(sourcePath, lines([message("user", "later", "summary", "Later append")])[0] + "\n"); }
    return read(...args);
  });
  const snapshot = snapshotClaudeSession(home, sourcePath, { HOME: home });
  t.mock.restoreAll();
  try {
    assert.equal(snapshot.sourceSha256, createHash("sha256").update(source).digest("hex"));
    assert.equal(snapshot.forkSlice.sourceBytes, Buffer.byteLength(source));
    assert.doesNotMatch(fs.readFileSync(snapshot.snapshotPath, "utf8"), /Later append/);
    assert.equal(path.basename(snapshot.snapshotPath), path.basename(sourcePath));
    assert.equal(fs.statSync(snapshot.snapshotPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(snapshot.snapshotPath)).mode & 0o777, 0o700);
  } finally { snapshot.cleanup(); }
  for (const key of ["CODEX_COMPANION_IMPORT_MAX_BYTES", "CODEX_COMPANION_FORK_BUDGET_BYTES"]) {
    assert.throws(() => snapshotClaudeSession(home, sourcePath, { HOME: home, [key]: "0" }));
  }
  t.mock.method(fs, "readSync", () => 0);
  assert.throws(() => snapshotClaudeSession(home, sourcePath, { HOME: home }), /changed while taking its snapshot/);
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(path.dirname(project)), ["synthetic"]);
});

function sessionFixture(t) {
  const dir = makeTempDir("fork-session-"), repo = path.join(dir, "repo");
  const home = path.join(dir, "home"), projects = path.join(home, ".claude", "projects");
  const source = path.join(projects, "-repo", "fork-contract.jsonl");
  const contents = JSON.stringify({ type: "user", message: { content: "Synthetic prior request" } }) + "\n";
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, contents);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "",
    CODEX_COMPANION_HOME: path.join(dir, "isolated"), CODEX_COMPANION_SESSION_ID: "fork-contract",
    CODEX_COMPANION_TRANSCRIPT_PATH: source };
  return { dir, repo, home, projects, source, contents, env };
}

test("fork session source priority is explicit, recorded, unique lookup, then matching environment", t => {
  const f = sessionFixture(t), sessionId = "fork-contract";
  const put = (directory, name = sessionId) => {
    const file = path.join(f.projects, directory, `${name}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, f.contents);
    return file;
  };
  const explicit = put("explicit"), recorded = put("recorded"), inherited = put("parent", "parent-session");
  const env = { ...f.env, CODEX_COMPANION_SESSION_ID: "parent-session", CODEX_COMPANION_TRANSCRIPT_PATH: inherited };
  const resolve = (options = {}, environment = env) => resolveClaudeSessionPath(f.repo, { sessionId, ...options }, environment);
  recordClaudeTranscript({ sessionId, transcriptPath: recorded }, env);
  assert.equal(resolve({ source: explicit }), fs.realpathSync(explicit));
  assert.equal(resolve(), fs.realpathSync(recorded), "SessionStart record wins over ambiguous lookup and inherited env");
  recordClaudeTranscript({ sessionId, transcriptPath: inherited }, env);
  assert.throws(() => resolve(), /must be named fork-contract.jsonl/, "wrong recorded path fails closed");
  fs.unlinkSync(claudeSnapshotFile(sessionId, env));
  assert.throws(() => resolve(), /Could not identify the current Claude transcript/, "ambiguous lookup cannot pick a project");
  assert.equal(resolve({}, f.env), fs.realpathSync(f.source), "matching Bash env is allowed after ambiguous lookup");
  assert.equal(resolveClaudeSessionPath(f.repo, {}, env), fs.realpathSync(inherited), "legacy no-session callers retain env path");
  fs.unlinkSync(explicit); fs.unlinkSync(recorded);
  assert.equal(resolve(), fs.realpathSync(f.source), "unique current-session leaf beats parent env");
  assert.equal(resolve({ source: inherited }), fs.realpathSync(inherited), "explicit source can select another session");
  const alias = put("alias"); fs.unlinkSync(alias); fs.symlinkSync(inherited, alias);
  recordClaudeTranscript({ sessionId, transcriptPath: alias }, env);
  assert.throws(() => resolve(), /must be named fork-contract.jsonl/, "canonical basename checked for implicit sources");
  fs.unlinkSync(claudeSnapshotFile(sessionId, env));
  fs.unlinkSync(f.source);
  assert.throws(() => resolve(), /Could not identify the current Claude transcript/);
  const disguised = put("nested/deeper");
  assert.throws(() => resolve({}, { ...env, CODEX_COMPANION_TRANSCRIPT_PATH: disguised }), /Could not identify/);
});

test("fork session fallback stays one project level deep and honors the Claude config root", t => {
  const f = sessionFixture(t), sessionId = "fork-contract";
  const config = path.join(f.dir, "configured-profile"), projects = path.join(config, "projects");
  const env = { ...f.env, CLAUDE_CONFIG_DIR: config, CODEX_COMPANION_SESSION_ID: "parent", CODEX_COMPANION_TRANSCRIPT_PATH: f.source };
  const resolve = () => resolveClaudeSessionPath(f.repo, { sessionId }, env);
  const deep = path.join(projects, "project", "subagents", `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(deep), { recursive: true }); fs.writeFileSync(deep, f.contents);
  fs.symlinkSync(path.dirname(f.source), path.join(projects, "project-alias"));
  const staging = path.join(projects, ".duet-import-abcdef"); fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, `${sessionId}.jsonl`), f.contents);
  assert.throws(resolve, /Could not identify/, "nested transcripts, project aliases and import staging do not count");
  const current = path.join(projects, "project", `${sessionId}.jsonl`); fs.writeFileSync(current, f.contents);
  assert.equal(resolve(), fs.realpathSync(current));
  assert.throws(() => resolveClaudeSessionPath(f.repo, { sessionId, source: f.source }, env), /only from/);
  assert.equal(resolveClaudeSessionPath(f.repo, { sessionId }, { ...env, CLAUDE_CONFIG_DIR: "relative-profile" }), fs.realpathSync(f.source));
});

test("fork rejects an implicit session transcript swapped to a parent symlink between resolution and snapshot", t => {
  const f = sessionFixture(t), parent = path.join(path.dirname(f.source), "parent-session.jsonl");
  fs.writeFileSync(parent, JSON.stringify({ type: "user", message: { content: "Only the parent conversation." } }) + "\n");
  const resolved = resolveClaudeSessionPath(f.repo, { sessionId: "fork-contract" }, f.env);
  fs.unlinkSync(resolved);
  fs.symlinkSync(parent, resolved);
  assert.throws(() => snapshotClaudeSession(f.repo, resolved, f.env, { sessionId: "fork-contract", explicitSource: false }), /must be named fork-contract.jsonl/);
  assert.deepEqual(fs.readdirSync(f.projects), ["-repo"], "no transcript was staged");
});

test("session snapshots refuse a leaf replaced after validation before reading any content", t => {
  const f = sessionFixture(t), source = fs.realpathSync(f.source), outside = path.join(f.dir, "outside.jsonl");
  const open = fs.openSync, read = fs.readSync;
  fs.writeFileSync(outside, "OUTSIDE_CONTENT");
  for (const replacement of ["symlink", "regular"]) {
    let swapped = false, reads = 0;
    t.mock.method(fs, "readSync", (...args) => { reads++; return read(...args); });
    t.mock.method(fs, "openSync", (file, ...args) => {
      if (file === source && !swapped) {
        swapped = true;
        fs.renameSync(source, `${source}.validated`);
        if (replacement === "symlink") fs.symlinkSync(outside, source);
        else fs.copyFileSync(outside, source);
      }
      return open(file, ...args);
    });
    try {
      assert.throws(() => snapshotClaudeSession(f.repo, source, f.env), replacement === "symlink" ? { code: "ELOOP" } : /changed after validation/);
      assert.equal(swapped, true);
      assert.equal(reads, 0);
      assert.deepEqual(fs.readdirSync(f.projects), ["-repo"]);
    } finally {
      t.mock.restoreAll();
      fs.unlinkSync(source); fs.renameSync(`${source}.validated`, source);
    }
  }
  assert.equal(fs.readFileSync(outside, "utf8"), "OUTSIDE_CONTENT");
});

test("fork filters thinking from structured auxiliary tool results before sizing", () => {
  for (const data of ["opaque", "X".repeat(20000)]) {
    const blocks = [{ type: "thinking", thinking: "private" }, { type: "redacted_thinking", data }, { type: "text", text: "keep" }];
    const call = { type: "assistant", uuid: "call", message: { content: [{ type: "tool_use", id: "id", name: "test", input: {} }] } };
    const primary = { type: "tool_result", tool_use_id: "id", content: blocks };
    for (const [aux, filtered] of [[blocks, blocks.slice(-1)], [{ result: { content: blocks } }, { result: { content: blocks.slice(-1) } }]]) {
      const result = { type: "user", parentUuid: "call", message: { content: [primary] }, toolUseResult: aux };
      const slice = sliceClaudeTranscript([call, result].map(x => JSON.stringify(x)));
      const retained = JSON.parse(slice.lines[1]);
      assert.deepEqual(retained.toolUseResult, filtered);
      assert.deepEqual(retained.message.content[0].content, blocks.slice(-1));
      assert.equal(slice.meta.trimmedToolResults, 0);
    }
  }
});
