// `openclaw plugins build` only supports feature/tool entries, so bundle the
// browser entry here and record its content-hashed path in the manifest.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { build } from "esbuild";

fs.rmSync("dist", { recursive: true, force: true });
await build({ entryPoints: ["src/index.ts"], outfile: "dist/index.js", bundle: true, platform: "node", format: "esm", target: "node22", external: ["openclaw/*"] });
const ui = { bundle: true, minify: true, write: false };
const js = (await build({ ...ui, entryPoints: ["src/control-ui.ts"], platform: "browser", format: "esm", target: "es2022" })).outputFiles[0].contents;
const css = (await build({ ...ui, entryPoints: ["src/control-ui.css"] })).outputFiles[0].contents;
const dir = `dist/control-ui/${createHash("sha256").update(js).update(css).digest("hex").slice(0, 16)}`;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(`${dir}/index.js`, js);
fs.writeFileSync(`${dir}/index.css`, css);
const manifest = JSON.parse(fs.readFileSync("openclaw.plugin.json", "utf8"));
manifest.controlUi = { entry: `${dir}/index.js`, styles: [`${dir}/index.css`] };
fs.writeFileSync("openclaw.plugin.json", `${JSON.stringify(manifest, null, 2)}\n`);

fs.rmSync("package", { recursive: true, force: true });
for (const item of ["dist", "openclaw.plugin.json", "package.json", "README.md", "LICENSE"]) {
  fs.cpSync(item, `package/${item}`, { recursive: true });
}
