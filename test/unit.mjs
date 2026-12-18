// What the Gateway method returns, against a fake metrics server, a fake machine and a fake nvidia-smi.
// Usage: node test/unit.mjs [work folder] [OpenClaw folder]   (test/run.sh passes both)
import { execFileSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { METRICS, fakeMachine, fakeMetrics } from "./fakes.mjs";
const W = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), "local-model-stats-unit-"));
const OC = process.argv[3] ?? fs.realpathSync(path.join(import.meta.dirname, "../node_modules/openclaw"));
let failed = 0; const check = (name, ok, extra = "") => { if (!ok) failed++; console.log(ok ? "PASS" : "FAIL", "method:", name, ok ? "" : extra); };
/** Deep equality that ignores key order. */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const show = (value) => JSON.stringify(value);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

fs.rmSync(W + "/unit", { recursive: true, force: true });
fs.mkdirSync(W + "/unit/node_modules", { recursive: true }); fs.symlinkSync(OC, W + "/unit/node_modules/openclaw");
fs.copyFileSync(path.join(import.meta.dirname, "../dist/index.js"), W + "/unit/i.mjs");
const plugin = (await import(W + "/unit/i.mjs")).default;
const metrics = fakeMetrics(18984); let machine = fakeMachine(W + "/unit/root");
const scopes = {};
const load = (pluginConfig, env = {}) => {
  const saved = { ...process.env }; Object.assign(process.env, { LOCAL_MODEL_STATS_ROOT: machine.root, LOCAL_MODEL_STATS_NVIDIA_SMI: machine.smi }, env);
  const m = {}; plugin.register({ pluginConfig, registerGatewayMethod: (n, h, o) => { scopes[n] = o?.scope; m[n.split(".")[1]] = () => h({ params: {} }); } });
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved);
  return m;
};
const NV = "0000:01:00.0", AMD = "0000:03:00.0";
const card = (reply, address) => reply.gpus?.find((gpu) => gpu.address === address);
const amdCard = (over = {}) => ({ address: AMD, label: "Radeon RX 7900 XTX", model: "Radeon RX 7900 XTX", hottest: 92, sensors: [{ label: "Edge", value: 71 }, { label: "Junction", value: 92 }, { label: "Memory", value: 84 }], asleep: false, ...over });
const nvCard = (over = {}) => ({ address: NV, label: "GeForce RTX 4060", model: "GeForce RTX 4060", hottest: 54, sensors: [{ label: "Core", value: 54 }], asleep: false, ...over });
const QUERY = "--query-gpu=pci.bus_id,temperature.gpu,temperature.memory,name --format=csv,noheader,nounits";
const m = load({ metricsUrl: metrics.url });

await metrics.up();
let r = await m.get();
check("normal: token-weighted average, not the mean of the rates", r.ok === true && same(r.speed, { average: 181.8, requests: 3, live: null }), show(r));
check("every card that reports a temperature, in PCI order", same(r.gpus.map((gpu) => gpu.address), [NV, AMD]), show(r.gpus));
check("AMD: edge, junction and memory by their hwmon labels; hottest shown", same(card(r, AMD), amdCard()), show(card(r, AMD)));
check("NVIDIA: core temperature and name from nvidia-smi; no memory sensor on GeForce", same(card(r, NV), nvCard()), show(card(r, NV)));
check("  nvidia-smi is run once, asking for bus, temperatures and name", same(machine.nvidia.calls(), [QUERY]), show(machine.nvidia.calls()));
check("nothing wrong: no error", r.error === undefined && r.gpuError === undefined, r.error);
check("both methods are read-only", scopes["local-model-stats.get"] === "operator.read" && scopes["local-model-stats.settings"] === "operator.read", show(scopes));

metrics.state.body = METRICS.running; r = await m.get();
check("a running request adds the current speed", same(r.speed, { average: 181.8, requests: 3, live: 176.4 }), show(r.speed));
metrics.state.body = METRICS.odd; r = await m.get();
check("requests without decode time are skipped", same(r.speed, { average: 198.4, requests: 2, live: null }), show(r.speed));
metrics.state.body = METRICS.none; r = await m.get();
check("no requests yet: no average, still an answer", same(r.speed, { average: null, requests: 0, live: null }) && r.gpus.length === 2, show(r));
metrics.state.body = "<html>not json"; r = await m.get();
check("a broken metrics reply leaves the temperatures", r.speed === null && same(card(r, AMD), amdCard()) && /^speed: /.test(r.error), show(r));
metrics.state.body = METRICS.normal; metrics.state.status = 503; r = await m.get();
check("an error status leaves the temperatures", r.speed === null && same(card(r, NV), nvCard()) && /HTTP 503/.test(r.error), show(r));
metrics.state.status = 200;
await metrics.down(); let t = Date.now(); r = await m.get();
check("model server down: no speed, temperatures still there", r.ok === true && r.speed === null && same(card(r, AMD), amdCard()) && /^speed: /.test(r.error), show(r));
check("  and it answers quickly", Date.now() - t < 1500, `${Date.now() - t} ms`);
await metrics.up();

machine.amd.set(70.9, null, 95.999); r = await m.get();
check("one sensor missing: the rest still count, rounded down", same(card(r, AMD), amdCard({ hottest: 95, sensors: [{ label: "Edge", value: 70 }, { label: "Memory", value: 95 }] })), show(card(r, AMD)));
fs.writeFileSync(machine.amd.folder + "/temp1_input", "garbage\n"); r = await m.get();
check("an unreadable value shows as missing", same(card(r, AMD)?.sensors, [{ label: "Edge", value: null }, { label: "Memory", value: 95 }]) && card(r, AMD).hottest === 95, show(card(r, AMD)));
fs.writeFileSync(machine.amd.folder + "/temp3_input", "\n"); r = await m.get();
check("no value readable: no temperature, and why", card(r, AMD)?.hottest === null && card(r, AMD).error === "Its sensors could not be read" && /gpu Radeon RX 7900 XTX: Its sensors/.test(r.error), show(r));
machine.amd.set(null, null, null); r = await m.get();
check("no sensor files: without chosen cards that card is left out", same(r.gpus.map((gpu) => gpu.address), [NV]) && r.speed?.average === 181.8, show(r));
machine.amd.set(71, 92, 84);

machine.nvidia.fail("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver. Make sure that the latest NVIDIA driver is installed and running."); r = await m.get();
check("nvidia-smi failing: that card has no temperature, and says why", card(r, NV)?.hottest === null && /^nvidia-smi: NVIDIA-SMI has failed/.test(card(r, NV).error), show(card(r, NV)));
check("  and the AMD card is still read", same(card(r, AMD), amdCard()), show(card(r, AMD)));
r = await load({ metricsUrl: metrics.url }, { LOCAL_MODEL_STATS_NVIDIA_SMI: W + "/no-such-nvidia-smi" }).get();
check("nvidia-smi not installed: said so", card(r, NV)?.error === "nvidia-smi: not installed", show(card(r, NV)));
machine.nvidia.set(54); machine.nvidia.hang(6); t = Date.now(); r = await m.get(); let took = Date.now() - t;
check("nvidia-smi hanging: given up after 2 s", card(r, NV)?.error === "nvidia-smi: no answer in 2 s" && took >= 1900 && took < 3000, `${took} ms ${show(card(r, NV))}`);
check("  and the AMD card is still read", same(card(r, AMD), amdCard()), show(card(r, AMD)));
// The killed run needs a moment to be reaped; the browser asks every 2 s.
machine.nvidia.set(54); await pause(500); r = await m.get();
check("  the next read runs it again", same(card(r, NV), nvCard()), show(card(r, NV)));
machine.nvidia.linger(5); t = Date.now(); r = await m.get();
check("nvidia-smi that never finishes: given up after 2 s", card(r, NV)?.error === "nvidia-smi: no answer in 2 s", show(card(r, NV)));
machine.nvidia.set(54); let calls = machine.nvidia.calls().length; r = await m.get();
check("  no second one starts beside it", card(r, NV)?.error === "nvidia-smi: an earlier run has not finished" && machine.nvidia.calls().length === calls, `${show(card(r, NV))} ${machine.nvidia.calls().length - calls} runs`);
while (Date.now() - t < 7000 && card(r, NV)?.hottest !== 54) { await pause(250); r = await m.get(); }
check("  until it has finished", same(card(r, NV), nvCard()), show(card(r, NV)));

calls = machine.nvidia.calls().length; machine.amd.sleep(true); machine.nvidia.sleep(true); r = await m.get();
check("cards powered down: asleep, not read", same(card(r, AMD), amdCard({ hottest: null, sensors: [], asleep: true })) && same(card(r, NV), nvCard({ hottest: null, sensors: [], asleep: true })), show(r.gpus));
check("  nvidia-smi is not run, so it does not wake the card", machine.nvidia.calls().length === calls, `${machine.nvidia.calls().length - calls} runs`);
check("  asleep is not an error", r.error === undefined, r.error);
machine.amd.sleep(false); machine.nvidia.sleep(false);

r = await load({ metricsUrl: metrics.url, gpus: [{ pci: "1002:744c", label: "XTX" }, { pci: "01:00.0", label: "4060" }] }).get();
check("chosen cards: in the chosen order, with their labels", same(r.gpus.map((gpu) => [gpu.address, gpu.label, gpu.hottest]), [[AMD, "XTX", 92], [NV, "4060", 54]]), show(r.gpus));
calls = machine.nvidia.calls().length; r = await load({ metricsUrl: metrics.url, gpus: [{ pci: "0000:03:00.0" }] }).get();
check("a full PCI address picks the card; its model names the row", same(r.gpus, [amdCard()]), show(r.gpus));
check("  nvidia-smi is not run when no chosen card needs it", machine.nvidia.calls().length === calls, `${machine.nvidia.calls().length - calls} runs`);
r = await load({ metricsUrl: metrics.url, gpus: [{ pci: "10de:2204" }, { pci: "1af4:1050" }, { pci: "nonsense" }] }).get();
check("a chosen card that is missing: no temperature, named from the ID list", same(r.gpus[0], { address: null, label: "GeForce RTX 3090", model: "GeForce RTX 3090", hottest: null, sensors: [], asleep: false, error: "No card 10de:2204 in this machine" }), show(r.gpus[0]));
check("a chosen card without sensors says so", r.gpus[1]?.address === "0000:00:01.0" && r.gpus[1].error === "Its driver (virtio-pci) reports no temperature", show(r.gpus[1]));
check("a bad pci value is reported, not thrown", r.gpus[2]?.address === null && /neither a PCI address/.test(r.gpus[2].error), show(r.gpus[2]));
check("  each problem is in the log line", /gpu GeForce RTX 3090: No card/.test(r.error) && /virtio-pci/.test(r.error) && /nonsense/.test(r.error), r.error);

const twin = machine.card("0000:04:00.0", { vendor: "0x1002", device: "0x744c", revision: "0xc8", driver: "amdgpu", sensors: [[1, "edge", 50], [2, "junction", 60], [3, "mem", 55]] });
r = await m.get();
check("two cards of one model are numbered in PCI order", same(r.gpus.map((gpu) => gpu.label), ["GeForce RTX 4060", "Radeon RX 7900 XTX #1", "Radeon RX 7900 XTX #2"]), show(r.gpus.map((gpu) => gpu.label)));
r = await load({ metricsUrl: metrics.url, gpus: [{ pci: "1002:744c" }, { pci: "1002:744c" }] }).get();
check("an ID chosen twice picks both cards with it", same(r.gpus.map((gpu) => gpu.address), [AMD, "0000:04:00.0"]), show(r.gpus));
fs.rmSync(twin.dir, { recursive: true });

machine.card("0000:05:00.0", { vendor: "0x8086", device: "0x56a0", driver: "xe", sensors: [[2, "pkg", 48], [3, "vram", 52]] });
machine.card("0000:06:00.0", { vendor: "0x10de", device: "0x2204", driver: "nouveau", sensors: [[1, null, 41]] });
machine.card("0000:07:00.0", { vendor: "0x1002", device: "0x744c", revision: "0xcc", driver: "amdgpu", sensors: [[1, "edge", 40]] });
machine.card("0000:08:00.0", { vendor: "0x1002", device: "0x744c", revision: "0xce", driver: "amdgpu", sensors: [[1, "edge", 40]] });
r = await m.get();
check("other drivers: their hwmon labels, or Sensor N without one", same(card(r, "0000:05:00.0")?.sensors, [{ label: "Package", value: 48 }, { label: "Memory", value: 52 }]) && same(card(r, "0000:06:00.0")?.sensors, [{ label: "Sensor 1", value: 41 }]), show(r.gpus));
check("  an NVIDIA card on nouveau is read through hwmon", card(r, "0000:06:00.0")?.label === "GeForce RTX 3090" && card(r, "0000:06:00.0").hottest === 41, show(card(r, "0000:06:00.0")));
check("  Intel is named from the ID list", card(r, "0000:05:00.0")?.label === "Arc A770", show(card(r, "0000:05:00.0")));
check("AMD names: libdrm's list by revision, else the PCI ID list", card(r, "0000:07:00.0")?.model === "Radeon RX 7900 XT" && card(r, "0000:08:00.0")?.model === "Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M", show(r.gpus.map((gpu) => gpu.model)));
for (const address of ["0000:05:00.0", "0000:06:00.0", "0000:07:00.0", "0000:08:00.0"]) fs.rmSync(path.join(machine.root, "sys/bus/pci/devices", address), { recursive: true });
machine.names(false); r = await load({ metricsUrl: metrics.url }).get(); machine.names(true);
check("without name lists: AMD named by address, NVIDIA by nvidia-smi", same(r.gpus.map((gpu) => gpu.label), ["GeForce RTX 4060", "GPU 03:00.0"]) && card(r, AMD)?.model === null, show(r.gpus));

const fifo = machine.amd.folder + "/temp9_input"; execFileSync("mkfifo", [fifo]);
t = Date.now(); r = await m.get(); took = Date.now() - t;
check("a sensor read that blocks: answered after 3 s anyway", same(r.gpus, []) && r.gpuError === "The sensors did not answer in 3 s" && took < 4000 && r.speed?.average === 181.8, `${took} ms ${show(r)}`);
r = await m.get();
check("  no new read starts while it is blocked", r.gpuError === "An earlier read of the sensors has not finished", show(r));
fs.writeFileSync(fifo, "40000\n"); await pause(1000); fs.rmSync(fifo); r = await m.get();
check("  until it has finished", same(card(r, AMD), amdCard()), show(r));

machine.remove(); r = await m.get();
check("no cards at all: none listed, and why; speed still there", same(r.gpus, []) && r.gpuError === "No graphics card reports a temperature" && r.speed?.average === 181.8, show(r));
await metrics.down(); r = await m.get();
check("both missing: both reasons", r.ok === true && r.speed === null && /^speed: .*; gpu: No graphics card/.test(r.error), r.error);
await metrics.up(); machine = fakeMachine(machine.root);

// gpuSsh: a fake ssh runs the real dump against the fake machine, through a cat that logs what it reads.
const bin = W + "/unit/bin"; fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(bin + "/cat", `#!/bin/sh\necho "$*" >> "${W}/unit/cat.log"\nexec /bin/cat "$@"\n`, { mode: 0o755 });
const fakeSsh = W + "/unit/ssh";
fs.writeFileSync(fakeSsh, `#!/bin/sh
case "$7" in
  gpubox) sed 's#/sys/#${machine.root}/sys/#g; s#/usr/share/#${machine.root}/usr/share/#g' > "$0.dump"; export PATH="${bin}:$PATH"; exec sh "$0.dump" ;;
  slowbox) echo "CARD 0000:03:00.0 0x1002 0x744c 0xc8 amdgpu active"; exec sleep 7 ;;
  gonebox) exit 255 ;;
  *) printf "Warning: Permanently added '%s' (ED25519) to the list of known hosts.\\nopenclaw@%s: Permission denied (publickey).\\n" "$7" "$7" >&2; exit 255 ;;
esac
`, { mode: 0o755 });
const remote = (config = {}, ssh = fakeSsh) => load({ metricsUrl: metrics.url, gpuSsh: "gpubox", ...config }, { LOCAL_MODEL_STATS_SSH: ssh });
const nvRemote = { address: NV, label: "GPU 01:00.0", model: null, hottest: null, sensors: [], asleep: false, error: "Its driver is nvidia, and nvidia-smi only runs on the Gateway machine" };
r = await remote().get();
check("gpuSsh: the other machine's cards, named from its AMD list", same(r.gpus, [nvRemote, amdCard()]) && r.speed?.average === 181.8, show(r));
fs.writeFileSync(machine.amd.folder + "/temp2_input", "\n"); r = await remote().get();
check("  an unreadable sensor shows as missing", same(card(r, AMD)?.sensors, [{ label: "Edge", value: 71 }, { label: "Junction", value: null }, { label: "Memory", value: 84 }]), show(card(r, AMD)));
for (const n of [1, 3]) fs.writeFileSync(machine.amd.folder + `/temp${n}_input`, "\n");
r = await remote().get();
check("  no value readable: the card stays, and says why", card(r, AMD)?.hottest === null && card(r, AMD).error === "Its sensors could not be read", show(r.gpus));
machine.amd.set(71, 92, 84); machine.amd.sleep(true); fs.rmSync(W + "/unit/cat.log", { force: true }); r = await remote().get(); machine.amd.sleep(false);
const catted = fs.readFileSync(W + "/unit/cat.log", "utf8");
check("  a card powered down: asleep, and its sensors are not read", same(card(r, AMD), amdCard({ hottest: null, sensors: [], asleep: true })) && !/hwmon4\/temp\d+_input/.test(catted), `${show(card(r, AMD))} ${catted.match(/\S*_input/g)}`);
r = await remote({ gpus: [{ pci: "03:00.0", label: "XTX" }, { pci: "10de:2204" }] }).get();
check("  chosen cards: in order, a missing one says where it looked", same(r.gpus.map((gpu) => [gpu.address, gpu.label, gpu.hottest, gpu.error]), [[AMD, "XTX", 92, undefined], [null, "GPU 10de:2204", null, "No card 10de:2204 on gpubox"]]), show(r.gpus));
r = await remote({ gpuSsh: "lockedbox" }).get();
check("  ssh refused: ssh's own reason, not its warning", r.gpuError === "ssh lockedbox: openclaw@lockedbox: Permission denied (publickey)." && r.speed?.average === 181.8, show(r));
t = Date.now(); r = await remote({ gpuSsh: "slowbox" }).get(); took = Date.now() - t;
check("  no answer: given up after 5 s, and said so", r.gpuError === "ssh slowbox: no answer in 5 s" && took < 6500, `${took} ms ${show(r)}`);
r = await remote({}, W + "/no-such-ssh").get();
check("  ssh not installed: said so", r.gpuError === "ssh gpubox: ssh is not installed", show(r));
// ssh that quits before reading the dump makes writing it fail (EPIPE); unhandled, that error would end the Gateway.
const uncaught = []; const onUncaught = (error) => uncaught.push(error.code ?? error.message);
process.on("uncaughtException", onUncaught);
const gone = remote({ gpuSsh: "gonebox" });
for (let i = 0; i < 60; i++) await gone.get();
await pause(100); process.off("uncaughtException", onUncaught);
check("  ssh that quits before reading: no uncaught error", uncaught.length === 0, show(uncaught));
// A sensor read that blocks there outlives the killed ssh; reads must not pile up behind it on that machine.
const stuckFifo = machine.amd.folder + "/temp9_input"; execFileSync("mkfifo", [stuckFifo]);
t = Date.now(); r = await remote().get(); took = Date.now() - t;
check("  a sensor read that blocks there: given up after 5 s", r.gpuError === "ssh gpubox: no answer in 5 s" && took < 6500, `${took} ms ${show(r)}`);
t = Date.now(); r = await remote().get(); took = Date.now() - t;
check("  no new read starts there while it is blocked", r.gpuError === "ssh gpubox: an earlier read of the sensors has not finished" && took < 2500, `${took} ms ${show(r)}`);
fs.writeFileSync(stuckFifo, "40000\n"); await pause(1000); fs.rmSync(stuckFifo); r = await remote().get();
check("  until it has finished", same(card(r, AMD), amdCard()), show(r));

check("providers default to vllm, speed on", same(await load(undefined).settings(), { ok: true, providers: ["vllm"], speed: true }));
check("providers setting is used", same(await load({ providers: ["My-Server", " ollama "] }).settings(), { ok: true, providers: ["my-server", "ollama"], speed: true }));
let hits = metrics.state.hits; const off = load({ metricsUrl: "" }); r = await off.get();
check("empty metricsUrl: no speed row, nothing fetched, no error", same(await off.settings(), { ok: true, providers: ["vllm"], speed: false }) && r.speed === null && metrics.state.hits === hits && r.error === undefined, show(r));
const saved = metrics.state.body; metrics.state.body = '# HELP x\nvllm:num_requests_running{model_name="m"} 1\nvllm:request_generation_tokens_sum{model_name="m"} 1000\nvllm:request_decode_time_seconds_sum{model_name="m"} 4\nvllm:request_decode_time_seconds_count{model_name="m"} 3\nradiance:decode_tokens_per_second{model_name="m"} 312.34\n';
r = await load({ metricsUrl: metrics.url }).get(); metrics.state.body = saved;
check("Prometheus metrics are read", same(r.speed, { average: 250, requests: 3, live: 312.3 }), show(r.speed));
hits = metrics.state.hits; await load({ metricsUrl: "http://127.0.0.1:9/metrics" }, { LOCAL_MODEL_STATS_METRICS_URL: metrics.url }).get();
check("environment overrides the metrics address", metrics.state.hits === hits + 1);

metrics.state.hits = 0; calls = machine.nvidia.calls().length; await Promise.all([m.get(), m.get(), m.get()]);
check("simultaneous callers share one read", metrics.state.hits === 1 && machine.nvidia.calls().length === calls + 1, `${metrics.state.hits} reads, ${machine.nvidia.calls().length - calls} nvidia-smi runs`);
await metrics.down();
console.log(failed ? `${failed} FAILED` : "ALL PASSED"); process.exit(failed ? 1 : 0);
