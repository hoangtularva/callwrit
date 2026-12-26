// One version for every published artifact (npm packages, Python SDK, server).
//   node scripts/version.mjs set 0.3.0      write the version everywhere
//   node scripts/version.mjs check [v0.3.0] fail if a file (or the release tag) disagrees
//   node scripts/version.mjs notes          print the CHANGELOG section of the current version
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const JSON_VERSION = /^(  "version": ")([^"]+)(")/m;
const FILES = [
  ["package.json", JSON_VERSION],
  ["packages/core/package.json", JSON_VERSION],
  ["packages/sdk-ts/package.json", JSON_VERSION],
  ["packages/mcp-gateway/package.json", JSON_VERSION],
  ["packages/mcp-gateway/src/gateway.ts", /^(export const VERSION = ")([^"]+)(")/m],
  ["sdk/python/pyproject.toml", /^(version = ")([^"]+)(")/m],
  ["sdk/python/callwrit/__init__.py", /^(__version__ = ")([^"]+)(")/m],
];
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const versionIn = (file, re) => read(file).match(re)?.[2] ?? fail(`${file}: no version found`);

const [cmd, arg] = process.argv.slice(2);
const current = versionIn(...FILES[0]);

/** Heading suffix and body of the current version's section in CHANGELOG.md. */
function section() {
  const parts = read("CHANGELOG.md").split(/^## /m).slice(1);
  const part = parts.find((p) => p.split(/\s/, 1)[0] === current) ?? fail(`CHANGELOG.md has no section for ${current}`);
  const eol = part.indexOf("\n");
  return { heading: part.slice(0, eol), body: part.slice(eol).trim() };
}

if (cmd === "set") {
  if (!/^\d+\.\d+\.\d+$/.test(arg ?? "")) fail("usage: version.mjs set X.Y.Z");
  for (const [file, re] of FILES) {
    versionIn(file, re);
    fs.writeFileSync(path.join(root, file), read(file).replace(re, `$1${arg}$3`));
  }
  const lock = JSON.parse(read("package-lock.json"));
  lock.version = lock.packages[""].version = arg;
  fs.writeFileSync(path.join(root, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`version set to ${arg}`);
} else if (cmd === "check") {
  const wrong = FILES.map(([f, re]) => [f, versionIn(f, re)]).filter(([, v]) => v !== current);
  if (wrong.length) fail(`expected ${current} everywhere:\n${wrong.map(([f, v]) => `  ${f}: ${v}`).join("\n")}`);
  if (arg) {
    if (arg !== `v${current}`) fail(`tag ${arg} does not match version ${current}`);
    const { heading, body } = section();
    if (/unreleased/i.test(heading)) fail(`CHANGELOG.md still marks ${current} as unreleased: replace it with the date`);
    if (!body) fail(`CHANGELOG.md section for ${current} is empty`);
  }
  console.log(`version ${current} ok`);
} else if (cmd === "notes") {
  console.log(section().body);
} else fail("usage: version.mjs set X.Y.Z | check [tag] | notes");
