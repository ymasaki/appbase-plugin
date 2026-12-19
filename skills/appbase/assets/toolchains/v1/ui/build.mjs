import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function readScreens() {
  const { screens } = JSON.parse(readFileSync("../app.json", "utf8"));
  if (!screens?.length) return ["main"];
  return screens.map(({ id }) => {
    if (typeof id !== "string" || !/^[a-z][a-z0-9_]{0,29}$/.test(id)) throw new Error("画面の ID を確認してください");
    return id;
  });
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
