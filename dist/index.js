// src/index.ts
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// src/gpus.ts
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
var SENSORS_TIMEOUT_MS = 3e3;
var NVIDIA_SMI_TIMEOUT_MS = 2e3;
var NVIDIA_SMI_ARGS = ["--query-gpu=pci.bus_id,temperature.gpu,temperature.memory,name", "--format=csv,noheader,nounits"];
var ADDRESS = /^(?:([0-9a-f]{4}|[0-9a-f]{8}):)?([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])$/u;
var DEVICE_ID = /^([0-9a-f]{4}):([0-9a-f]{4})$/u;
var SENSOR_NAMES = { edge: "Edge", junction: "Junction", mem: "Memory", vram: "Memory", pkg: "Package" };
var PCI_IDS = ["usr/share/misc/pci.ids", "usr/share/hwdata/pci.ids", "usr/share/pci.ids"];
var AMDGPU_IDS = "usr/share/libdrm/amdgpu.ids";
var readText = (file) => fs.readFile(file, "utf8").then((text) => text.trim(), () => "");
var hexOf = (text) => text.toLowerCase().replace(/^0x/u, "");
var byNumber = (a, b) => Number(a.replace(/\D+/gu, "")) - Number(b.replace(/\D+/gu, ""));
var messageOf = (error) => error instanceof Error ? error.message : String(error);
function normalAddress(text) {
  const match = ADDRESS.exec(text.trim().toLowerCase());
  if (!match) return null;
  const domain = Number.parseInt(match[1] ?? "0", 16).toString(16).padStart(4, "0");
  return `${domain}:${match[2]}:${match[3]}.${match[4]}`;
}
var withoutMaker = (name) => name.trim().replace(/^(?:AMD|NVIDIA|Intel(?:\(R\))?)\s+/iu, "").trim();
async function listCards(root) {
  const devices = path.join(root, "sys/bus/pci/devices");
  const names = (await fs.readdir(devices).catch(() => [])).sort();
  const classes = await Promise.all(names.map((name) => readText(path.join(devices, name, "class"))));
  const display = names.filter((_, index) => /^0x03/iu.test(classes[index] ?? ""));
  return Promise.all(
    display.map(async (name) => {
      const dir = path.join(devices, name);
      const [vendor, device, revision, driver] = await Promise.all([
        readText(path.join(dir, "vendor")),
        readText(path.join(dir, "device")),
        readText(path.join(dir, "revision")),
        fs.readlink(path.join(dir, "driver")).then((link) => path.basename(link), () => null)
      ]);
      return { address: normalAddress(name) ?? name.toLowerCase(), dir, vendor: hexOf(vendor), device: hexOf(device), revision: hexOf(revision), driver };
    })
  );
}
async function temperatureFiles(dir) {
  const base = path.join(dir, "hwmon");
  const found = [];
  for (const hwmon of (await fs.readdir(base).catch(() => [])).filter((name) => /^hwmon\d+$/u.test(name)).sort(byNumber)) {
    const folder = path.join(base, hwmon);
    for (const input of (await fs.readdir(folder).catch(() => [])).filter((name) => /^temp\d+_input$/u.test(name)).sort(byNumber)) {
      const index = input.replace(/\D+/gu, "");
      const label = (await readText(path.join(folder, `temp${index}_label`))).toLowerCase();
      found.push({ label: label ? SENSOR_NAMES[label] ?? label.charAt(0).toUpperCase() + label.slice(1) : `Sensor ${index}`, file: path.join(folder, input) });
    }
  }
  return found;
}
var degreesOf = (text) => /^-?\d+$/u.test(text) ? Math.floor(Number(text) / 1e3) : null;
var wholeOf = (text) => /^-?\d+(?:\.\d+)?$/u.test(text) ? Math.floor(Number(text)) : null;
function parseNvidiaSmi(stdout) {
  const cards = /* @__PURE__ */ new Map();
  for (const line of stdout.split("\n")) {
    const [bus = "", core = "", memory = "", ...name] = line.split(",").map((part) => part.trim());
    const address = normalAddress(bus);
    if (address) cards.set(address, { core: wholeOf(core), memory: wholeOf(memory), model: withoutMaker(name.join(", ")) || null });
  }
  return cards;
}
async function lookUpModels(root, wanted) {
  const found = /* @__PURE__ */ new Map();
  if (wanted.length === 0) return found;
  const lines = async (file) => (await fs.readFile(path.join(root, file), "utf8").catch(() => "")).split("\n");
  const amd = /* @__PURE__ */ new Map();
  if (wanted.some((ids) => ids.vendor === "1002")) {
    for (const line of await lines(AMDGPU_IDS)) {
      const match = /^([0-9a-f]{4}),\s*([0-9a-f]{2}),\s*(.+?)\s*$/iu.exec(line);
      if (match) amd.set(`${match[1].toLowerCase()}:${match[2].toLowerCase()}`, match[3]);
    }
  }
  const pci = /* @__PURE__ */ new Map();
  const vendors = new Set(wanted.map((ids) => ids.vendor));
  for (const file of PCI_IDS) {
    const list = await lines(file);
    if (list.length < 2) continue;
    let vendor = "";
    for (const line of list) {
      const vendorLine = /^([0-9a-f]{4})\s/u.exec(line);
      if (vendorLine || line.startsWith("C ")) {
        vendor = vendorLine && vendors.has(vendorLine[1]) ? vendorLine[1] : "";
        continue;
      }
      const deviceLine = vendor ? /^\t([0-9a-f]{4})\s+(.+?)\s*$/u.exec(line) : null;
      if (deviceLine) pci.set(`${vendor}:${deviceLine[1]}`, /\[([^\]]+)\]$/u.exec(deviceLine[2])?.[1] ?? deviceLine[2]);
    }
    break;
  }
  for (const ids of wanted) {
    const name = (ids.vendor === "1002" ? amd.get(`${ids.device}:${ids.revision}`) : void 0) ?? pci.get(`${ids.vendor}:${ids.device}`);
    found.set(`${ids.vendor}:${ids.device}:${ids.revision}`, name ? withoutMaker(name) : null);
  }
  return found;
}
function pickCards(cards, gpus, where) {
  const taken = /* @__PURE__ */ new Set();
  return gpus.map((choice) => {
    const address = normalAddress(choice.pci);
    const id = DEVICE_ID.exec(choice.pci.trim().toLowerCase());
    if (!address && !id) return { card: null, choice, problem: `"${choice.pci}" is neither a PCI address like 0000:03:00.0 nor an ID like 1002:744c` };
    const card = cards.find((other) => address ? other.address === address : !taken.has(other) && other.vendor === id?.[1] && other.device === id?.[2]);
    if (!card) return { card: null, choice, problem: `No card ${choice.pci} ${where}` };
    taken.add(card);
    return { card, choice };
  });
}
function labelsOf(rows) {
  const names = rows.map((row) => row.label ?? row.model ?? `GPU ${row.address?.replace(/^0000:/u, "") ?? row.pci ?? ""}`.trim());
  const automatic = (index) => rows[index].label === void 0;
  const count = (name) => names.filter((other, index) => automatic(index) && other === name).length;
  const seen = /* @__PURE__ */ new Map();
  return names.map((name, index) => {
    if (!automatic(index) || count(name) < 2) return name;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    return `${name} #${seen.get(name)}`;
  });
}
var REMOTE_DUMP = `if command -v flock >/dev/null 2>&1; then
  exec 9>"/tmp/local-model-stats-$(id -u).lock"
  flock -w 1 9 || { echo BUSY; exit 0; }
fi
for d in /sys/bus/pci/devices/*; do
  [ -e "$d/class" ] || continue
  case "$(cat "$d/class")" in 0x03*) ;; *) continue ;; esac
  a=\${d##*/}
  drv=-
  [ -L "$d/driver" ] && drv=$(basename "$(readlink "$d/driver")")
  st=$(cat "$d/power/runtime_status" 2>/dev/null); st=\${st:--}
  echo "CARD $a $(cat "$d/vendor") $(cat "$d/device") $(cat "$d/revision") $drv $st"
  for hw in "$d"/hwmon/hwmon*; do
    [ -d "$hw" ] || continue
    for t in "$hw"/temp*_input; do
      [ -e "$t" ] || continue
      n=\${t##*temp}; n=\${n%%_*}
      lbl=$(cat "$hw/temp\${n}_label" 2>/dev/null); lbl=\${lbl:--}
      v=-; [ "$st" = suspended ] || v=$(cat "$t" 2>/dev/null); v=\${v:--}
      echo "TEMP $a $n $v $lbl"
    done
  done
done
grep -ihE '^[0-9a-f]{4},' /usr/share/libdrm/amdgpu.ids 2>/dev/null | sed 's/^/IDS /'
`;
function parseRemoteDump(text) {
  const cards = /* @__PURE__ */ new Map();
  const names = /* @__PURE__ */ new Map();
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/u);
    if (parts[0] === "CARD" && parts.length === 7) {
      const [, address, vendor, device, revision, driver, status] = parts;
      cards.set(address, { address: normalAddress(address) ?? address.toLowerCase(), vendor: hexOf(vendor), device: hexOf(device), revision: hexOf(revision), driver: driver === "-" ? "" : driver, status, sensors: [] });
    } else if (parts[0] === "TEMP" && parts.length >= 5) {
      const [, address, index, value, ...words] = parts;
      const card = cards.get(address);
      if (card) {
        const label = words.join(" ");
        const key = label.toLowerCase();
        card.sensors.push({ label: SENSOR_NAMES[key] ?? (label === "-" ? `Sensor ${index}` : key.charAt(0).toUpperCase() + key.slice(1)), value });
      }
    } else if (parts[0] === "IDS") {
      const match = /^IDS\s+([0-9a-f]{4}),\s*([0-9a-f]{2}),\s*(.+?)\s*$/iu.exec(line);
      if (match) names.set(`${match[1].toLowerCase()}:${match[2].toLowerCase()}`, withoutMaker(match[3]));
    }
  }
  return { cards: [...cards.values()], names };
}
var REMOTE_TIMEOUT_MS = 5e3;
async function readRemote(options) {
  const target = options.gpuSsh ?? "";
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(
      options.ssh ?? "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "StrictHostKeyChecking=accept-new", target, "sh", "-s"],
      { maxBuffer: 1 << 18, timeout: REMOTE_TIMEOUT_MS, windowsHide: true },
      (error, out, err) => {
        if (!error) return resolve(String(out));
        const said = String(err).split("\n").map((line) => line.trim()).filter(Boolean).pop();
        const why = error.code === "ENOENT" ? "ssh is not installed" : error.killed ? `no answer in ${REMOTE_TIMEOUT_MS / 1e3} s` : said ?? error.message;
        reject(new Error(`ssh ${target}: ${why}`));
      }
    );
    child.stdin?.on("error", () => void 0).end(REMOTE_DUMP);
  });
  if (stdout.startsWith("BUSY")) throw new Error(`ssh ${target}: an earlier read of the sensors has not finished`);
  const { cards: found, names } = parseRemoteDump(stdout);
  const entries = options.gpus.length > 0 ? pickCards(found, options.gpus, `on ${target}`) : found.filter((card) => card.sensors.length > 0 || card.driver === "nvidia").map((card) => ({ card }));
  const rows = entries.map(({ card, problem }) => {
    if (!card) return { address: null, model: null, hottest: null, sensors: [], asleep: false, error: problem };
    const base = { address: card.address, model: names.get(`${card.device}:${card.revision}`) ?? null, hottest: null, sensors: [], asleep: false };
    if (card.status === "suspended") return { ...base, asleep: true };
    let sensors = [];
    let error;
    if (card.sensors.length > 0) {
      sensors = card.sensors.map(({ label, value }) => ({ label, value: degreesOf(value) }));
    } else if (card.driver === "nvidia") {
      error = "Its driver is nvidia, and nvidia-smi only runs on the Gateway machine";
    } else {
      error = card.driver ? `Its driver (${card.driver}) reports no temperature` : "No driver is using it";
    }
    const values = sensors.flatMap((sensor) => sensor.value === null ? [] : [sensor.value]);
    if (!error && values.length === 0) error = "Its sensors could not be read";
    return { ...base, sensors, hottest: values.length > 0 ? Math.max(...values) : null, ...error ? { error } : {} };
  });
  const labels = labelsOf(rows.map((row, index) => ({ ...row, label: entries[index].choice?.label, pci: entries[index].choice?.pci })));
  return rows.map((row, index) => ({ ...row, label: labels[index] }));
}
function gpuReader(options) {
  if (options.gpuSsh) return () => readRemote(options);
  const models = /* @__PURE__ */ new Map();
  let smiRunning;
  let stuck;
  const runNvidiaSmi = () => new Promise((resolve, reject) => {
    if (smiRunning) return reject(new Error("nvidia-smi: an earlier run has not finished"));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`nvidia-smi: no answer in ${NVIDIA_SMI_TIMEOUT_MS / 1e3} s`));
    }, NVIDIA_SMI_TIMEOUT_MS);
    const child = execFile(options.nvidiaSmi, NVIDIA_SMI_ARGS, { maxBuffer: 1 << 16, windowsHide: true }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (!error) return resolve(parseNvidiaSmi(String(stdout)));
      const said = `${stdout}
${stderr}`.split("\n").map((line) => line.trim()).find(Boolean);
      reject(new Error(`nvidia-smi: ${error.code === "ENOENT" ? "not installed" : said ?? error.message}`));
    });
    smiRunning = child;
    child.once("close", () => smiRunning = void 0);
    child.once("error", () => smiRunning = void 0);
  });
  async function read() {
    const cards = await listCards(options.root);
    const entries = options.gpus.length > 0 ? pickCards(cards, options.gpus, "in this machine") : cards.map((card) => ({ card }));
    const looked = await Promise.all(
      entries.map(async (entry) => {
        if (!entry.card) return { ...entry, asleep: false, files: [] };
        const [status, files] = await Promise.all([readText(path.join(entry.card.dir, "power/runtime_status")), temperatureFiles(entry.card.dir)]);
        return { ...entry, asleep: status === "suspended", files };
      })
    );
    const shown = options.gpus.length > 0 ? looked : looked.filter((entry) => entry.files.length > 0 || entry.card?.driver === "nvidia");
    const needsSmi = shown.some((entry) => entry.card && !entry.asleep && entry.files.length === 0 && entry.card.driver === "nvidia");
    const smi = needsSmi ? await runNvidiaSmi().then((found) => ({ found }), (error) => ({ error: messageOf(error) })) : void 0;
    const ids = shown.flatMap((entry) => {
      if (entry.card) return [entry.card];
      const id = entry.choice ? DEVICE_ID.exec(entry.choice.pci.trim().toLowerCase()) : null;
      return id ? [{ vendor: id[1], device: id[2], revision: "" }] : [];
    });
    const unknown = ids.filter((card) => !models.has(`${card.vendor}:${card.device}:${card.revision}`));
    for (const [key, name] of await lookUpModels(options.root, unknown)) models.set(key, name);
    const rows = await Promise.all(
      shown.map(async (entry) => {
        const { card } = entry;
        const id = !card && entry.choice ? DEVICE_ID.exec(entry.choice.pci.trim().toLowerCase()) : null;
        const listed = card ? models.get(`${card.vendor}:${card.device}:${card.revision}`) : id ? models.get(`${id[1]}:${id[2]}:`) : null;
        const base = { address: card?.address ?? null, model: listed ?? null, hottest: null, sensors: [], asleep: false };
        if (!card) return { ...base, error: entry.problem };
        if (entry.asleep) return { ...base, asleep: true };
        let sensors = [];
        let model = base.model;
        let error;
        if (entry.files.length > 0) {
          sensors = await Promise.all(entry.files.map(async ({ label, file }) => ({ label, value: degreesOf(await readText(file)) })));
        } else if (card.driver === "nvidia") {
          const found = smi && "found" in smi ? smi.found.get(card.address) : void 0;
          if (smi && "error" in smi) error = smi.error;
          else if (!found) error = "nvidia-smi does not list it";
          else {
            model = found.model ?? model;
            sensors = [{ label: "Core", value: found.core }, ...found.memory === null ? [] : [{ label: "Memory", value: found.memory }]];
          }
        } else {
          error = card.driver ? `Its driver (${card.driver}) reports no temperature` : "No driver is using it";
        }
        const values = sensors.flatMap((sensor) => sensor.value === null ? [] : [sensor.value]);
        if (!error && values.length === 0) error = "Its sensors could not be read";
        return { ...base, model, sensors, hottest: values.length > 0 ? Math.max(...values) : null, ...error ? { error } : {} };
      })
    );
    const labels = labelsOf(rows.map((row, index) => ({ ...row, label: shown[index].choice?.label, pci: shown[index].choice?.pci })));
    return rows.map((row, index) => ({ ...row, label: labels[index] }));
  }
  return async () => {
    if (stuck) throw new Error("An earlier read of the sensors has not finished");
    const reading = read();
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        stuck = reading.catch(() => void 0).finally(() => stuck = void 0);
        reject(new Error(`The sensors did not answer in ${SENSORS_TIMEOUT_MS / 1e3} s`));
      }, SENSORS_TIMEOUT_MS);
    });
    try {
      return await Promise.race([reading, late]);
    } finally {
      clearTimeout(timer);
    }
  };
}

// src/stats.ts
var DEFAULT_PROVIDERS = ["vllm"];
var DEFAULT_METRICS_URL = "http://127.0.0.1:8000/metrics";
var METRICS_TIMEOUT_MS = 2e3;
function readSettings(config, env = process.env) {
  const given = config ?? {};
  const text = (value, fallback) => typeof value === "string" && value.trim() ? value.trim() : fallback;
  const providers = Array.isArray(given.providers) ? given.providers.filter((item) => typeof item === "string") : DEFAULT_PROVIDERS;
  const gpus = (Array.isArray(given.gpus) ? given.gpus : []).flatMap((item) => {
    const entry = typeof item === "string" ? { pci: item } : item ?? {};
    if (typeof entry.pci !== "string" || !entry.pci.trim()) return [];
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    return [{ pci: entry.pci.trim(), ...label ? { label } : {} }];
  });
  return {
    providers: providers.map((item) => item.trim().toLowerCase()).filter(Boolean),
    // An empty address is kept: it turns the speed row off.
    metricsUrl: text(env.LOCAL_MODEL_STATS_METRICS_URL, typeof given.metricsUrl === "string" ? given.metricsUrl.trim() : DEFAULT_METRICS_URL),
    gpus,
    gpuSsh: typeof given.gpuSsh === "string" ? given.gpuSsh.trim() : "",
    ssh: text(env.LOCAL_MODEL_STATS_SSH, "ssh"),
    root: text(env.LOCAL_MODEL_STATS_ROOT, "/"),
    nvidiaSmi: text(env.LOCAL_MODEL_STATS_NVIDIA_SMI, "nvidia-smi")
  };
}
var finite = (value) => typeof value === "number" && Number.isFinite(value);
var round = (value) => Math.round(value * 10) / 10;
function speedOf(metrics) {
  const { requests, live } = metrics ?? {};
  let tokens = 0;
  let ms = 0;
  let counted = 0;
  for (const request of Array.isArray(requests) ? requests : []) {
    const { engine_generated: generated, decode_ms: decode } = request ?? {};
    if (!finite(generated) || !finite(decode) || generated < 0 || decode <= 0) continue;
    tokens += generated;
    ms += decode;
    counted += 1;
  }
  const now = live?.tok_s;
  return { average: counted ? round(tokens / ms * 1e3) : null, requests: counted, live: finite(now) && now >= 0 ? round(now) : null };
}
async function readSpeed(url) {
  const reply = await fetch(url, { signal: AbortSignal.timeout(METRICS_TIMEOUT_MS), headers: { accept: "application/json" } });
  if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
  const body = await reply.text();
  return body.trimStart().startsWith("{") ? speedOf(JSON.parse(body)) : speedOfPrometheus(body);
}
function speedOfPrometheus(body) {
  const sum = (name) => {
    let total = null;
    for (const line of body.split("\n")) {
      if (!line.startsWith(name + "{") && !line.startsWith(name + " ")) continue;
      const value = Number(line.trim().split(/\s+/u).pop());
      if (Number.isFinite(value)) total = (total ?? 0) + value;
    }
    return total;
  };
  if (!/^(vllm|radiance):/mu.test(body)) throw new Error("metrics reply is neither JSON nor Prometheus text");
  const tokens = sum("vllm:request_generation_tokens_sum");
  const seconds = sum("vllm:request_decode_time_seconds_sum");
  const running = sum("vllm:num_requests_running") ?? 0;
  const now = sum("radiance:decode_tokens_per_second");
  return {
    average: finite(tokens) && finite(seconds) && seconds > 0 ? round(tokens / seconds) : null,
    requests: sum("vllm:request_decode_time_seconds_count") ?? 0,
    live: running > 0 && finite(now) && now >= 0 ? round(now) : null
  };
}
var reason = (error) => {
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error instanceof Error ? error.message : String(error)}${cause}`;
};
async function getStats(settings, readGpus) {
  const [speed, gpus] = await Promise.allSettled([settings.metricsUrl ? readSpeed(settings.metricsUrl) : Promise.resolve(null), readGpus()]);
  const cards = gpus.status === "fulfilled" ? gpus.value : [];
  const gpuError = gpus.status === "rejected" ? reason(gpus.reason) : cards.length === 0 ? "No graphics card reports a temperature" : void 0;
  const errors = [
    ...speed.status === "rejected" ? [`speed: ${reason(speed.reason)}`] : [],
    ...gpuError ? [`gpu: ${gpuError}`] : [],
    ...cards.flatMap((gpu) => gpu.error ? [`gpu ${gpu.label}: ${gpu.error}`] : [])
  ];
  return {
    ok: true,
    speed: speed.status === "fulfilled" ? speed.value : null,
    gpus: cards,
    ...gpuError ? { gpuError } : {},
    ...errors.length > 0 ? { error: errors.join("; ") } : {}
  };
}

// src/index.ts
var index_default = definePluginEntry({
  id: "local-model-stats",
  name: "Local Model Stats",
  description: "Show the local model's speed and the GPU temperatures in the webchat context popover.",
  register(api) {
    const settings = readSettings(api.pluginConfig);
    const readGpus = gpuReader(settings);
    let running;
    api.registerGatewayMethod(
      "local-model-stats.get",
      async () => {
        running ??= getStats(settings, readGpus).finally(() => {
          running = void 0;
        });
        return running;
      },
      { scope: "operator.read" }
    );
    api.registerGatewayMethod(
      "local-model-stats.settings",
      async () => ({ ok: true, providers: settings.providers, speed: settings.metricsUrl !== "" }),
      { scope: "operator.read" }
    );
  }
});
export {
  index_default as default
};
