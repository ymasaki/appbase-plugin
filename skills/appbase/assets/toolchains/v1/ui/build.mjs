import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Read screen ids from ../spec/app.yaml (defaults to ["main"] for single-screen apps). */
function readScreens() {
  if (!existsSync("../spec/app.yaml")) return ["main"];
  const raw = readFileSync("../spec/app.yaml", "utf8");
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, "").trimEnd());
  const start = lines.findIndex((l) => /^(?:screens|"screens"|'screens')\s*:(\s|$)/.test(l));
  if (start < 0) return ["main"];
  const ids = [];
  const head = lines[start].replace(/^(?:screens|"screens"|'screens')\s*:/, "").trim();
  if (head) {
    let flow = head;
    for (let k = start + 1; k < lines.length && (!lines[k].trim() || /^\s/.test(lines[k])); k++) {
      flow += ` ${lines[k].trim()}`;
    }
    for (const m of flow.matchAll(/\bid\s*:\s*['"]?([a-z][a-z0-9_]{0,29})['"]?/g)) ids.push(m[1]);
  } else {
    let itemIndent = null;
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      const dash = /^-(\s|$)/.test(line.trimStart());
      if (itemIndent === null) {
        if (!dash) break;
        itemIndent = indent;
      }
      if (indent < itemIndent || (indent === itemIndent && !dash)) break;
      const m = line.match(/(?:^|\s|-\s|\{\s*|,\s*)id\s*:\s*['"]?([a-z][a-z0-9_]{0,29})['"]?(?:\s|,|\}|$)/);
      if (m) ids.push(m[1]);
    }
  }
  return ids.length ? ids : ["main"];
}

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
cpSync("public", "dist", { recursive: true });

const screens = readScreens();
const inputs = {};
const outputs = {};
for (let i = 0; i < screens.length; i++) {
  const id = screens[i];
  const entry = i === 0 ? "src/main.tsx" : `src/${id}/main.tsx`;
  const outfile = i === 0 ? "dist/app.js" : `dist/${id}/app.js`;
  mkdirSync(dirname(outfile), { recursive: true });
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    outfile,
    logLevel: "warning",
    metafile: true,
  });
  Object.assign(inputs, result.metafile?.inputs || {});
  Object.assign(outputs, result.metafile?.outputs || {});
}
// What the build took in: publishing checks only these packages for known vulnerabilities.
writeFileSync(".build-meta.json", JSON.stringify({ inputs, outputs }));
