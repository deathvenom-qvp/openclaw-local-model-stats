// What a user sees in the context popover, on a throwaway Gateway in a headless Chromium browser.
// BROWSER=<path> picks the browser; otherwise the first of Brave, Chrome and Chromium that is installed.
import fs from "node:fs";
import { createRequire } from "node:module";
import { METRICS, PORTS, fakeMachine, fakeMetrics, fakeModel } from "./fakes.mjs";
const [, , W, OC] = process.argv; const { chromium } = createRequire(OC + "/package.json")("playwright-core");
let failed = 0; const check = (name, ok, extra = "") => { if (!ok) failed++; console.log(ok ? "PASS" : "FAIL", "popover:", name, ok ? "" : extra); };
const browser = process.env.BROWSER || ["/opt/brave.com/brave/brave", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((file) => fs.existsSync(file));
if (!browser) { console.log("FAIL popover: no browser found; set BROWSER"); process.exit(1); }
const metrics = fakeMetrics(); await metrics.up(); const model = fakeModel(); await model.up(); let machine = fakeMachine(W + "/root");
// CI runners may not allow Chrome's sandbox; the pages here are local fakes.
const ctx = await chromium.launchPersistentContext(W + "/browser", { executablePath: browser, headless: true, viewport: { width: 1200, height: 800 }, deviceScaleFactor: 2, colorScheme: "dark", args: process.env.CI ? ["--no-sandbox"] : [] });
const p = ctx.pages()[0] ?? (await ctx.newPage()); p.on("pageerror", (e) => console.log("[pageerror]", e.message.slice(0, 200)));
const base = `http://127.0.0.1:${PORTS.gateway}`;
const wait = async (test, ms = 15000) => { const s = Date.now(); while (Date.now() - s < ms) { if (await test()) return true; await p.waitForTimeout(100); } return false; };
const ring = p.locator("summary.context-ring"); const popover = p.locator("section.context-usage__popover"); const ours = p.locator(".local-model-stats");
/** The plugin's rows as [name, value, hover text]. */
const rows = () => p.evaluate(() => [...document.querySelectorAll(".local-model-stats [role=row]")].map((row) => [row.querySelector("[role=rowheader]")?.textContent ?? "", row.querySelector("[role=cell]")?.textContent ?? "", row.querySelector("[role=cell]")?.title ?? ""]));
const shown = async () => JSON.stringify((await rows()).map(([name, value]) => [name, value]));
const shows = (want, ms) => wait(async () => (await shown()) === JSON.stringify(want), ms);
const XTX = "Radeon RX 7900 XTX", RTX = "GeForce RTX 4060";
const smiRuns = () => machine.nvidia.calls().length;
/** Open an agent's chat and send one message, so the session has a model and a context ring. */
const chat = async (agent) => { await p.goto(`${base}/chat/${agent}`); const box = p.locator("textarea, [contenteditable=true]").first(); await box.waitFor({ timeout: 20000 }); await p.waitForTimeout(1500); await box.fill("hello"); await box.press("Enter"); return wait(async () => (await ring.count()) === 1 && (await p.evaluate(() => document.body.innerText)).includes("Fake reply."), 30000); };
const open = async () => { await ring.click(); return wait(() => popover.isVisible()); };
const close = async () => { await p.keyboard.press("Escape"); return wait(async () => !(await popover.isVisible())); };
const readsDuring = async (ms) => { const hits = metrics.state.hits, runs = smiRuns(); await p.waitForTimeout(ms); return [metrics.state.hits - hits, smiRuns() - runs]; };

await p.goto(`${base}/chat/main#token=testtoken-local-only`); await p.waitForTimeout(8000);
check("local chat has a context ring after a reply", await chat("main"), (await p.evaluate(() => document.body.innerText)).slice(-300));
check("nothing is read before the popover opens", metrics.state.hits === 0 && smiRuns() === 0 && (await ours.count()) === 0, `${metrics.state.hits} reads, ${smiRuns()} nvidia-smi runs`);
check("popover opens", await open());
check("local chat shows speed and one row per card, in PCI order", await shows([["Speed", "182 tok/s avg"], [RTX, "54 C"], [XTX, "92 C"]]), await shown());
check("rows sit last in the popover, as a table", await p.evaluate(() => { const b = document.querySelector(".local-model-stats"); return !!b && b.parentElement?.matches("section.context-usage__popover") && !b.nextElementSibling && b.querySelectorAll("[role=table] > [role=row]").length === 3; }));
check("rows look like the popover's own rows", await p.evaluate(() => { const style = (e) => { const s = getComputedStyle(e); return [s.fontSize, s.fontWeight, s.color, s.fontFamily].join(); }; const host = document.querySelector("[data-chat-usage-row] [role=cell]"), hostLabel = document.querySelector("[data-chat-usage-row] [role=rowheader]"); return !!host && [...document.querySelectorAll("[data-local-model-stats]")].every((row) => { const mine = row.querySelector("[role=cell]"), label = row.querySelector("[role=rowheader]"); return style(host) === style(mine) && style(hostLabel) === style(label) && Math.abs(host.getBoundingClientRect().right - mine.getBoundingClientRect().right) < 1 && Math.abs(hostLabel.getBoundingClientRect().left - label.getBoundingClientRect().left) < 1; }); }));
let titles = (await rows()).map((row) => row[2]);
check("hover text names the card, its address and its sensors", titles[2] === `${XTX} · 0000:03:00.0\nEdge 71 C · Junction 92 C · Memory 84 C` && titles[1] === `${RTX} · 0000:01:00.0\nCore 54 C`, JSON.stringify(titles));
check("hover text says what the average covers", titles[0] === "Average over the last 3 requests", titles[0]);
const pb = await popover.boundingBox(); const clip = { x: Math.max(0, pb.x - 30), y: Math.max(0, pb.y - 20), width: Math.min(1200, pb.width + 60), height: Math.min(800 - Math.max(0, pb.y - 20), pb.height + 110) };
await p.screenshot({ path: W + "/popover.png", clip }); await p.screenshot({ path: W + "/popover-page.png" });

metrics.state.body = METRICS.running; machine.amd.set(72, 95, 86); machine.nvidia.set(57);
check("updates while open: current speed and new temperatures", await shows([["Speed", "182 tok/s avg · 176 now"], [RTX, "57 C"], [XTX, "95 C"]], 6000), await shown());
await p.screenshot({ path: W + "/popover-running.png", clip });
let [reads, runs] = await readsDuring(6500); check("polls about every 2 s, nvidia-smi once each time", reads >= 2 && reads <= 4 && runs === reads, `${reads} reads, ${runs} nvidia-smi runs in 6.5 s`);

await metrics.down(); check("model server off: speed not available, temperatures stay", await shows([["Speed", "not available"], [RTX, "57 C"], [XTX, "95 C"]], 8000), await shown());
await p.screenshot({ path: W + "/popover-model-off.png", clip });
machine.amd.set(null, null, null); machine.nvidia.fail("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.");
check("AMD sensors gone: its row goes; nvidia-smi failing: not available", await shows([["Speed", "not available"], [RTX, "not available"]], 6000), await shown());
check("  hover text says why", /^GeForce RTX 4060 · 0000:01:00\.0\nnvidia-smi: NVIDIA-SMI has failed/.test((await rows())[1]?.[2] ?? ""), (await rows())[1]?.[2]);
machine.remove(); check("no cards at all: one GPU row, not available", await shows([["Speed", "not available"], ["GPU", "not available"]], 6000), await shown());
check("  hover text says why", (await rows())[1]?.[2] === "No graphics card reports a temperature", (await rows())[1]?.[2]);
await metrics.up(); metrics.state.body = METRICS.none; check("model server back with no requests", await shows([["Speed", "no requests yet"], ["GPU", "not available"]], 6000), await shown());
metrics.state.body = METRICS.normal; machine = fakeMachine(W + "/root"); machine.amd.set(60, 61, 62); machine.nvidia.set(50);
check("everything back", await shows([["Speed", "182 tok/s avg"], [RTX, "50 C"], [XTX, "62 C"]], 6000), await shown());
runs = smiRuns(); machine.amd.sleep(true); machine.nvidia.sleep(true);
check("cards powered down: asleep", await shows([["Speed", "182 tok/s avg"], [RTX, "asleep"], [XTX, "asleep"]], 6000), await shown());
[reads, runs] = [0, smiRuns()]; await p.waitForTimeout(4500); check("  and nvidia-smi is not run", smiRuns() === runs, `${smiRuns() - runs} runs`);
machine.amd.sleep(false); machine.nvidia.sleep(false);
machine.nvidia.set(50, null, "NVIDIA GeForce RTX 4060 Ti Super Extra Long Founders Edition 16 GB");
check("a long card name", await wait(async () => (await rows())[1]?.[0].startsWith("GeForce RTX 4060 Ti Super"), 6000), await shown());
check("  is cut short instead of widening the popover", await p.evaluate(() => { const pop = document.querySelector("section.context-usage__popover"), header = document.querySelectorAll(".local-model-stats [role=rowheader]")[1]; return pop.scrollWidth <= pop.clientWidth && header.scrollWidth > header.clientWidth && getComputedStyle(header).textOverflow === "ellipsis"; }));
await p.screenshot({ path: W + "/popover-long-name.png", clip }); machine.nvidia.set(50);

await p.emulateMedia({ colorScheme: "light" }); await p.waitForTimeout(600); await p.screenshot({ path: W + "/popover-light.png", clip }); await p.emulateMedia({ colorScheme: "dark" });

check("popover closes", await close()); await p.waitForTimeout(2500);
[reads, runs] = await readsDuring(7000); check("closing the popover stops the requests", reads === 0 && runs === 0 && (await ours.count()) === 0, `${reads} reads, ${runs} nvidia-smi runs in 7 s, ${await ours.count()} blocks`);
machine.amd.set(50, 51, 52); await open();
check("reopening keeps one row per card while it waits", (await rows()).length === 3, await shown());
check("  then shows new values", await shows([["Speed", "182 tok/s avg"], [RTX, "50 C"], [XTX, "52 C"]], 6000), await shown());
check("one block after reopening", (await ours.count()) === 1); await close();

await p.setViewportSize({ width: 390, height: 780 }); await p.waitForTimeout(1500); await p.locator("textarea, [contenteditable=true]").first().click(); await wait(() => ring.isVisible(), 5000);
machine.amd.set(71, 92, 84); machine.nvidia.set(54); await open(); check("phone width: same rows", await shows([["Speed", "182 tok/s avg"], [RTX, "54 C"], [XTX, "92 C"]], 6000), await shown());
const fit = await p.evaluate(() => { const r = document.querySelector(".local-model-stats").getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.width > 200; }); check("phone width: rows fit the screen", fit);
await p.screenshot({ path: W + "/popover-phone.png" }); await close(); await p.setViewportSize({ width: 1200, height: 800 }); await p.waitForTimeout(800);

await p.waitForTimeout(2500); metrics.state.hits = 0; runs = smiRuns();
check("chat on another provider has a context ring", await chat("cloud"), (await p.evaluate(() => document.body.innerText)).slice(-300));
check("  and it is on the other provider", /cloudy/.test(await p.locator(".chat-controls__model-trigger").innerText()), await p.locator(".chat-controls__model-trigger").innerText().catch(() => "?"));
await open(); await p.waitForTimeout(5000);
check("chat on another provider shows no rows", (await popover.isVisible()) && (await ours.count()) === 0, `${await ours.count()} blocks`);
check("  and reads nothing", metrics.state.hits === 0 && smiRuns() === runs, `${metrics.state.hits} reads, ${smiRuns() - runs} nvidia-smi runs`);
await p.screenshot({ path: W + "/popover-other-provider.png" }); await close();

await p.goto(`${base}/chat/main`); await wait(async () => (await ring.count()) === 1, 20000); await open();
check("back in the local chat the rows return", await shows([["Speed", "182 tok/s avg"], [RTX, "54 C"], [XTX, "92 C"]], 8000), await shown());
await close(); await ctx.close(); await metrics.down(); await model.down();
console.log(failed ? `${failed} FAILED` : "ALL PASSED"); process.exit(failed ? 1 : 0);
