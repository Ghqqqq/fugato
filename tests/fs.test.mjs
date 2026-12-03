import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readHookInput, readStdinIfPiped } from "../plugins/codex/scripts/lib/fs.mjs";
import { makeTempDir } from "./helpers.mjs";

const reader = new URL("../plugins/codex/scripts/lib/fs.mjs", import.meta.url).href;
const fdSource = `
  import fs from "node:fs";
  import { readStdinIfPiped } from ${JSON.stringify(reader)};
  const [mode] = process.argv.slice(1);
  if (mode === "blocking") process.stdin._handle.setBlocking(true);
  if (mode === "closed") fs.closeSync(0);
  console.log(JSON.stringify(readStdinIfPiped()));
`;

test("stdin reads files and interrupted pipes, treats closed or TTY input as empty, and enforces byte caps", t => {
  const dir = makeTempDir("stdin-reader-"), file = path.join(dir, "input");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, "字🙂\n");
  const readFd = (mode, input = "", stdio) => spawnSync(process.execPath, ["--input-type=module", "-e", fdSource, mode], {
    input: stdio ? undefined : input, stdio, encoding: "utf8", timeout: 10000
  });
  const fd = fs.openSync(file, "r");
  try {
    const result = readFd("file", "", [fd, "pipe", "pipe"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout), "字🙂\n");
  } finally { fs.closeSync(fd); }
  for (const [mode, input, expected] of [["blocking", "字🙂\n", "字🙂\n"], ["closed", "", ""]]) {
    const result = readFd(mode, input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout), expected);
  }
  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const setTTY = value => Object.defineProperty(process.stdin, "isTTY", { configurable: true, value });
  t.after(() => origIsTTY ? Object.defineProperty(process.stdin, "isTTY", origIsTTY) : delete process.stdin.isTTY);
  setTTY(true); assert.equal(readStdinIfPiped(), "");
  setTTY(false);
  // Multi-chunk 128 KiB UTF-8 split across 64 KiB boundary with EAGAIN/EWOULDBLOCK/EINTR retries.
  const large = `${"x".repeat(65535)}字🙂${"y".repeat(65536)}`, raw = Buffer.from(large, "utf8");
  const chunks = [raw.subarray(0, 65536), "EAGAIN", raw.subarray(65536, 65540), "EINTR", raw.subarray(65540), "EWOULDBLOCK", Buffer.alloc(0)];
  let step = 0;
  t.mock.method(fs, "readSync", (fdArg, buffer, offset, length) => {
    assert.equal(fdArg, 0);
    const next = chunks[step++];
    if (typeof next === "string") throw Object.assign(new Error("interrupted read"), { code: next });
    const count = Math.min(next.length, length);
    next.copy(buffer, offset, 0, count);
    if (count < next.length) chunks.splice(step, 0, next.subarray(count));
    return count;
  });
  assert.equal(readStdinIfPiped(), large);
  chunks.splice(0, chunks.length, Buffer.from("字", "utf8"), Buffer.alloc(0)); step = 0;
  assert.equal(readStdinIfPiped({ maxBytes: 3 }), "字");
  chunks.splice(0, chunks.length, Buffer.from("字", "utf8"), Buffer.alloc(0)); step = 0;
  assert.throws(() => readStdinIfPiped({ maxBytes: 2 }), /Stdin exceeds the 2-byte limit/);
});

test("hook stdin completes without EOF, bounds incomplete input and removes its listeners", async t => {
  const origStdin = Object.getOwnPropertyDescriptor(process, "stdin");
  t.after(() => Object.defineProperty(process, "stdin", origStdin));
  const input = () => {
    const stream = new PassThrough();
    Object.defineProperty(process, "stdin", { configurable: true, value: stream });
    return stream;
  };
  const stream = input(), text = JSON.stringify({ text: "字🙂" }), pending = readHookInput(), bytes = Buffer.from(text);
  stream.write(bytes.subarray(0, 9)); stream.write(bytes.subarray(9));
  assert.equal(await pending, text);
  assert.equal(stream.readableEnded, false);
  for (const event of ["data", "end", "error"]) assert.equal(stream.listenerCount(event), 0);
  assert.equal(stream.isPaused(), true);
  const incomplete = input(), timeout = readHookInput({ timeoutMs: 25 }); incomplete.write("{");
  assert.equal(await timeout, "{"); assert.equal(incomplete.listenerCount("data"), 0);
  const ended = input(), eof = readHookInput(); ended.end(); assert.equal(await eof, "");
  const capped = input(), oversized = readHookInput({ maxBytes: 4 }); capped.write('"字"');
  await assert.rejects(oversized, /Stdin exceeds the 4-byte limit/);
});
