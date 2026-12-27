// Builds each screen of app.json into dist/. Any other tool may take its place: publishing
// needs only `npm run build` to write dist/ with every screen's index.html.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";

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
for (let i = 0; i < screens.length; i++) {
  const id = screens[i];
  const entry = i === 0 ? "src/main.ts" : `src/${id}/main.ts`;
  const outfile = i === 0 ? "dist/app.js" : `dist/${id}/app.js`;
  await build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    outfile,
    logLevel: "warning",
  });
}
