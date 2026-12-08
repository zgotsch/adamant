import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const artifactDir = resolve(
  root,
  process.env.RELEASE_OUTPUT ?? "release-artifacts",
);
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const temp = await realpath(await mkdtemp(join(tmpdir(), "adamant-consumer-")));
const cache =
  process.env.npm_config_cache ?? join(tmpdir(), "adamant-npm-cache");
const steps: { command: string[]; status: string }[] = [];
async function run(
  command: string[],
  cwd = root,
  capture = false,
  env: Record<string, string | undefined> = {},
) {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, npm_config_cache: cache, ...env },
    stdout: capture ? "pipe" : "inherit",
    stderr: "inherit",
  });
  const output = capture ? await new Response(child.stdout).text() : "";
  const code = await child.exited;
  steps.push({ command, status: code === 0 ? "passed" : `failed (${code})` });
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}`);
  return output;
}
await mkdir(artifactDir, { recursive: true });
await rm(join(artifactDir, "report.json"), { force: true });
await rm(join(artifactDir, "failure.json"), { force: true });
try {
  await run(["bun", "run", "check"]);
  await run(["bun", "run", "docs:build"]);
  const packed = JSON.parse(
    await run(
      [
        "npm",
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        artifactDir,
      ],
      root,
      true,
    ),
  );
  const pack = packed[0];
  const tarball = join(artifactDir, pack.filename);
  const files = pack.files.map(
    (file: { path: string }) => file.path,
  ) as string[];
  for (const required of [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/testing/index.js",
    "dist/testing/index.d.ts",
    "dist/wasm/adamant_wasm.js",
    "dist/wasm/adamant_wasm_bg.wasm",
    "dist/wasm/package.json",
  ]) {
    if (!files.includes(required))
      throw new Error(`Packed artifact is missing ${required}`);
  }
  await writeFile(
    join(temp, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  // Install only the tarball and compiler, with lifecycle scripts disabled. No workspace links or source aliases.
  await run(
    [
      "npm",
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=0",
      "--fetch-timeout=30000",
      tarball,
      "typescript@5.9.3",
      "@types/node@24.0.0",
    ],
    temp,
  );
  const installed = join(temp, "node_modules", manifest.name);
  if (!(await realpath(installed)).startsWith(`${temp}/`))
    throw new Error("Consumer resolved outside isolated installation");
  const installedManifest = JSON.parse(
    await readFile(join(installed, "package.json"), "utf8"),
  );
  if (
    installedManifest.name !== manifest.name ||
    installedManifest.version !== manifest.version
  )
    throw new Error("Installed package identity differs");
  const boundary = JSON.parse(
    await readFile(join(installed, "dist/wasm/package.json"), "utf8"),
  );
  if (boundary.type !== "commonjs")
    throw new Error("WASM wrapper lost its CommonJS boundary");
  const source = (
    await readFile(join(root, "scripts/consumer/smoke.ts"), "utf8")
  ).replaceAll("__PACKAGE_NAME__", manifest.name);
  await writeFile(join(temp, "smoke.ts"), source);
  await writeFile(
    join(temp, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: false,
        types: ["node"],
        outDir: "compiled",
      },
      include: ["smoke.ts"],
    }),
  );
  await run(
    [
      "node",
      join(temp, "node_modules/typescript/bin/tsc"),
      "-p",
      join(temp, "tsconfig.json"),
    ],
    temp,
  );
  const runtimes = [
    {
      name: "Node 20",
      command: process.env.RELEASE_NODE20 ?? "node20",
      major: "20",
    },
    {
      name: "Node 22",
      command: process.env.RELEASE_NODE22 ?? "node22",
      major: "22",
    },
    { name: "Bun", command: process.execPath, major: undefined },
  ];
  const results = [];
  for (const runtime of runtimes) {
    const executable =
      Bun.which(runtime.command) ??
      (runtime.command.startsWith("/") ? runtime.command : undefined);
    if (!executable)
      throw new Error(
        `Missing ${runtime.name}: set RELEASE_NODE20 and RELEASE_NODE22 to installed executables`,
      );
    // Runtime verification cannot invoke Rust, wasm-pack, or any build tools from PATH.
    const output = await run(
      [executable, join(temp, "compiled/smoke.js")],
      temp,
      true,
      { PATH: "/nonexistent", NODE_PATH: "" },
    );
    const result = JSON.parse(output.trim());
    if (runtime.major && result.runtime.node.split(".")[0] !== runtime.major)
      throw new Error(
        `${runtime.name} executable reported ${result.runtime.node}`,
      );
    results.push({ name: runtime.name, ...result });
  }
  const measurement = JSON.parse(
    await run(["bun", "scripts/measure-reader.ts", "1000"], root, true),
  );
  const bytes = await readFile(tarball);
  const report = {
    status: "prepared, not published",
    packageName: manifest.name,
    version: manifest.version,
    private: manifest.private === true,
    publishConfig: manifest.publishConfig,
    tarball: basename(tarball),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    integrity: pack.integrity,
    files: pack.files,
    runtimes: results,
    measurement,
    steps,
    generatedAt: new Date().toISOString(),
    publication:
      "Awaiting final release authorization; verify manifest registry, access, version and tag before publishing this exact tarball. Any manifest change requires a new artifact check.",
  };
  await writeFile(
    join(artifactDir, "report.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(
    JSON.stringify(
      {
        package: `${manifest.name}@${manifest.version}`,
        sha256: report.sha256,
        report: join(artifactDir, "report.json"),
        status: report.status,
      },
      null,
      2,
    ),
  );
} catch (error) {
  await writeFile(
    join(artifactDir, "failure.json"),
    JSON.stringify(
      { error: String(error), steps, generatedAt: new Date().toISOString() },
      null,
      2,
    ),
  );
  throw error;
} finally {
  await rm(temp, { recursive: true, force: true });
}
