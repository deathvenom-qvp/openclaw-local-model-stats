// Stand-ins for the model server, its metrics, the cards' sensor files and nvidia-smi.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const PORTS = { gateway: 18987, model: 18986, metrics: 18985 };

const request = (generated, ms, at) => ({ id: `r${at}`, time: 1796774000 + at, finish: "stop", engine_generated: generated, decode_ms: ms, decode_tok_s: Math.round((generated / ms) * 1e4) / 10 });
const IDLE = { state: null, tok_s: null, tok_s_mean: null, generated: null };
/** 8,000 tokens in 44 s is 181.8 tok/s. A plain mean of the three rates would be 203.4. */
export const METRICS = {
  normal: { engine: { model: "fake" }, live: IDLE, requests: [request(4000, 22000, 3), request(3979, 21915, 2), request(21, 85, 1)] },
  running: { engine: { model: "fake" }, live: { state: "generating", tok_s: 176.4, tok_s_mean: 179.9, generated: 508 }, requests: [request(4000, 22000, 3), request(3979, 21915, 2), request(21, 85, 1)] },
  none: { engine: { model: "fake" }, live: IDLE, requests: [] },
  odd: { engine: { model: "fake" }, live: IDLE, requests: [request(1000, 5000, 4), { id: "nodecode", engine_generated: 500, decode_ms: 0 }, { id: "nulls", engine_generated: null, decode_ms: null }, null, request(0, 40, 5)] },
};

/** A metrics server that can be switched off, the way a heat stop leaves the port closed. */
export function fakeMetrics(port = PORTS.metrics) {
  const state = { body: METRICS.normal, hits: 0, status: 200 };
  let server;
  const up = () => new Promise((done) => {
    server = http.createServer((req, res) => {
      if (req.url !== "/metrics") return void res.writeHead(404).end();
      state.hits += 1;
      res.writeHead(state.status, { "content-type": "application/json" }).end(typeof state.body === "string" ? state.body : JSON.stringify(state.body));
    }).listen(port, "127.0.0.1", done);
  });
  const down = () => new Promise((done) => { if (!server) return done(); server.closeAllConnections(); server.close(done); server = undefined; });
  return { state, up, down, url: `http://127.0.0.1:${port}/metrics` };
}

/** Just enough of an OpenAI-style chat endpoint for the Gateway to finish a turn. */
export function fakeModel(port = PORTS.model) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk)).on("end", () => {
      if (!req.url.endsWith("/chat/completions")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fake", object: "model" }] }));
      const stream = /"stream"\s*:\s*true/u.test(body);
      const usage = { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 };
      const base = { id: "chatcmpl-fake", created: 1796774000, model: "fake" };
      if (!stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fake reply." }, finish_reason: "stop" }], usage }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...data })}\n\n`);
      send({ choices: [{ index: 0, delta: { role: "assistant", content: "Fake reply." }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      send({ choices: [], usage });
      res.end("data: [DONE]\n\n");
    });
  });
  return { up: () => new Promise((done) => server.listen(port, "127.0.0.1", done)), down: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

/** Lines of the name lists that the fake cards need, in the real files' formats. */
const PCI_IDS = ["# Fake pci.ids", "1002  Advanced Micro Devices, Inc. [AMD/ATI]", "\t744c  Navi 31 [Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M]", "\t\t1002 0e3b  RX 7900 GRE", "\tab30  Navi 31 HDMI/DP Audio", "10de  NVIDIA Corporation", "\t2204  GA102 [GeForce RTX 3090]", "\t2882  AD107 [GeForce RTX 4060]", "1af4  Red Hat, Inc.", "\t1050  Virtio 1.0 GPU", "8086  Intel Corporation", "\t1237  440FX - 82441FX PMC [Natoma]", "\t56a0  DG2 [Arc A770]", "C 03  Display controller", "\t00  VGA compatible controller", ""].join("\n");
const AMDGPU_IDS = ["# List of AMDGPU IDs", "#", "1.0.0", "744C,\tC8,\tAMD Radeon RX 7900 XTX", "744C,\tCC,\tAMD Radeon RX 7900 XT", ""].join("\n");

/**
 * Stands in for nvidia-smi: prints `nvidia-smi.out`, exits with `nvidia-smi.code`
 * and counts its runs. `nvidia-smi.hang` makes it hang; `nvidia-smi.linger`
 * leaves a process holding its output open after it exits, as a run stuck in
 * the driver would, so it never finishes.
 */
const NVIDIA_SMI = `#!/bin/sh
here=$(dirname "$0")
echo "$*" >> "$here/nvidia-smi.calls"
[ -f "$here/nvidia-smi.hang" ] && exec sleep "$(cat "$here/nvidia-smi.hang")"
[ -f "$here/nvidia-smi.linger" ] && sleep "$(cat "$here/nvidia-smi.linger")" &
cat "$here/nvidia-smi.out"
exit "$(cat "$here/nvidia-smi.code")"
`;

/**
 * A machine as sysfs shows it, under `root` in place of `/`: an NVIDIA card
 * at 01:00.0 read through nvidia-smi, an AMD card at 03:00.0 read through
 * hwmon, and devices that are no such cards around them.
 */
export function fakeMachine(root) {
  const devices = path.join(root, "sys/bus/pci/devices");
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  /** A PCI device; `sensors` are hwmon temperature files as [index, label or null, degrees]. */
  const card = (address, { cls = "0x030000", vendor, device, revision = "0x00", driver = null, sensors = null, hwmon = "hwmon2" }) => {
    const dir = path.join(devices, address);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [file, text] of [["class", cls], ["vendor", vendor], ["device", device], ["revision", revision], ["power/runtime_status", "active"]]) write(path.join(dir, file), `${text}\n`);
    if (driver) fs.symlinkSync(`../../../bus/pci/drivers/${driver}`, path.join(dir, "driver"));
    const folder = path.join(dir, "hwmon", hwmon);
    /** Degrees C by sensor; null removes that sensor's files. */
    const set = (...values) => values.forEach((value, at) => {
      const [index, label] = sensors[at];
      for (const name of ["input", "label"]) fs.rmSync(path.join(folder, `temp${index}_${name}`), { force: true });
      if (value === null) return;
      write(path.join(folder, `temp${index}_input`), `${Math.round(value * 1000)}\n`);
      if (label) write(path.join(folder, `temp${index}_label`), `${label}\n`);
    });
    if (sensors) { fs.mkdirSync(folder, { recursive: true }); set(...sensors.map((sensor) => sensor[2])); }
    return { dir, folder, set, sleep: (asleep) => write(path.join(dir, "power/runtime_status"), asleep ? "suspended\n" : "active\n") };
  };
  fs.rmSync(path.join(root, "sys"), { recursive: true, force: true });
  card("0000:00:00.0", { cls: "0x060000", vendor: "0x8086", device: "0x1237" });
  card("0000:00:01.0", { vendor: "0x1af4", device: "0x1050", driver: "virtio-pci" });
  const nvidiaCard = card("0000:01:00.0", { vendor: "0x10de", device: "0x2882", revision: "0xa1", driver: "nvidia" });
  card("0000:03:00.1", { cls: "0x040300", vendor: "0x1002", device: "0xab30", driver: "snd_hda_intel", sensors: [[1, null, 33]] });
  const amd = card("0000:03:00.0", { vendor: "0x1002", device: "0x744c", revision: "0xc8", driver: "amdgpu", sensors: [[1, "edge", 71], [2, "junction", 92], [3, "mem", 84]], hwmon: "hwmon4" });

  const smi = path.join(root, "nvidia-smi");
  write(smi, NVIDIA_SMI); fs.chmodSync(smi, 0o755);
  const state = (name) => path.join(root, `nvidia-smi.${name}`);
  const calm = () => { for (const name of ["hang", "linger"]) fs.rmSync(state(name), { force: true }); };
  const nvidia = {
    ...nvidiaCard,
    /** What nvidia-smi reports for the card; null memory is `N/A`, as on GeForce cards. */
    set: (core, memory = null, name = "NVIDIA GeForce RTX 4060") => { calm(); write(state("out"), `00000000:01:00.0, ${core}, ${memory ?? "N/A"}, ${name}\n`); write(state("code"), "0"); },
    fail: (text, code = 9) => { calm(); write(state("out"), `${text}\n`); write(state("code"), String(code)); },
    hang: (seconds) => write(state("hang"), String(seconds)),
    linger: (seconds) => write(state("linger"), String(seconds)),
    calls: () => (fs.existsSync(state("calls")) ? fs.readFileSync(state("calls"), "utf8").split("\n").filter(Boolean) : []),
  };
  nvidia.set(54);
  /** The name lists; without them cards are named by address. */
  const names = (present) => {
    for (const [file, text] of [["usr/share/misc/pci.ids", PCI_IDS], ["usr/share/libdrm/amdgpu.ids", AMDGPU_IDS]]) {
      if (present) write(path.join(root, file), text);
      else fs.rmSync(path.join(root, file), { force: true });
    }
  };
  names(true);
  return { root, smi, card, amd, nvidia, names, remove: () => fs.rmSync(path.join(root, "sys"), { recursive: true, force: true }) };
}
