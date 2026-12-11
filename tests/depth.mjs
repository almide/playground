#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WASI } from "node:wasi";
import { dropUnusedLocals } from "../web/locals.js";

const ALMIDE_BIN = process.env.ALMIDE_BIN || join(homedir(), ".local/almide/almide");
const DEPTH = 5000;

const PROGRAMS = {
  "a sum": [
    `fn f(n: Int) -> Int = if n == 0 then 0 else n + f(n - 1)

effect fn main() -> Unit = println("\${f(${DEPTH})}")
`,
    `${(DEPTH * (DEPTH + 1)) / 2}`,
  ],
  "a list": [
    `fn f(n: Int) -> List[Int] = if n == 0 then [] else f(n - 1) + [n]

effect fn main() -> Unit = println("\${list.len(f(${DEPTH}))}")
`,
    `${DEPTH}`,
  ],
  "an effect fn": [
    `effect fn f(n: Int) -> Int = if n == 0 then 0 else n + f(n - 1)!

effect fn main() -> Unit = println("\${f(${DEPTH})!}")
`,
    `${(DEPTH * (DEPTH + 1)) / 2}`,
  ],
  floats: [
    `fn f(n: Int, x: Float) -> Float = if n == 0 then x else 0.5 + f(n - 1, x)

effect fn main() -> Unit = println("\${f(${DEPTH}, 1.5)}")
`,
    `${DEPTH / 2 + 1.5}`,
  ],
};

const dir = mkdtempSync(join(tmpdir(), "almide-depth-"));
const source = join(dir, "main.almd");
const built = join(dir, "main.wasm");
const printed = join(dir, "out.txt");

async function run(bytes) {
  const stdout = openSync(printed, "w");
  try {
    const wasi = new WASI({ version: "preview1", stdout, returnOnExit: true });
    const { instance } = await WebAssembly.instantiate(bytes, wasi.getImportObject());
    const code = wasi.start(instance);
    return code === 0 ? readFileSync(printed, "utf8").trim() : `exit ${code}`;
  } catch (e) {
    return String(e);
  } finally {
    closeSync(stdout);
  }
}

let failed = 0;
for (const [name, [text, expected]] of Object.entries(PROGRAMS)) {
  writeFileSync(source, text);
  execFileSync(ALMIDE_BIN, ["build", source, "--target", "wasm", "-o", built], { stdio: ["ignore", "ignore", "inherit"] });
  const bytes = new Uint8Array(readFileSync(built));
  const trimmed = dropUnusedLocals(bytes);
  const got = await run(trimmed);
  const ok = trimmed !== bytes && got === expected;
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${name}, ${DEPTH} calls deep${ok ? "" : ` — ${trimmed === bytes ? "the module was not rewritten; " : ""}got ${got}, expected ${expected}`}`);
}

rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
