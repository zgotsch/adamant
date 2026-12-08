import { readFile, writeFile, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const generatedDirectory = fileURLToPath(
  new URL("../src/wasm", import.meta.url),
);

const build = Bun.spawn(
  [
    "wasm-pack",
    "build",
    "crates/adamant-wasm",
    "--target",
    "nodejs",
    "--out-dir",
    "../../src/wasm",
    "--release",
    "--",
    "--features",
    "wasm",
  ],
  {
    cwd: repositoryRoot,
    stdout: "inherit",
    stderr: "inherit",
  },
);

const exitCode = await build.exited;
if (exitCode !== 0) {
  throw new Error(`wasm-pack exited with status ${exitCode}`);
}

// wasm-pack generates an ignore-all file for publish-only output directories.
// These bindings are source-controlled so Rust and the shipped WASM stay in sync.
try {
  await unlink(`${generatedDirectory}/.gitignore`);
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
    throw error;
  }
}

// Preserve an explicit CommonJS boundary for the Node-targeted generated wrapper.
const packagePath = `${generatedDirectory}/package.json`;
const generatedPackage = JSON.parse(await readFile(packagePath, "utf8"));
generatedPackage.type = "commonjs";
await writeFile(packagePath, JSON.stringify(generatedPackage, null, 2) + "\n");
