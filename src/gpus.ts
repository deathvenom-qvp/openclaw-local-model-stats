import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

/** One entry of the `gpus` setting: a card by PCI address or by vendor:device ID, and its row name. */
export type GpuChoice = { pci: string; label?: string };

/** One temperature sensor of a card, in whole degrees C; `value` is null when it could not be read. */
export type Sensor = { label: string; value: number | null };

export type Gpu = {
  /** PCI address, as `0000:03:00.0`; null for a chosen card that is not in the machine. */
  address: string | null;
  /** The row name: the chosen label, else the model name. */
  label: string;
  /** Model name, as `Radeon RX 7900 XTX`; null when nothing names the card. */
  model: string | null;
  /** The hottest sensor; null when none could be read. */
  hottest: number | null;
  sensors: Sensor[];
  /** The card is powered down to save energy and was not woken to read it. */
  asleep: boolean;
  /** Why there is no reading. */
  error?: string;
};

export type GpuOptions = {
  /** Cards to show, in this order. Empty shows every card that reports a temperature. */
  gpus: GpuChoice[];
  /** Stands in for `/` when finding sysfs and the name lists. Only tests change it. */
  root: string;
  /** The nvidia-smi command. Only tests change it. */
  nvidiaSmi: string;
  /** Read the cards over SSH from this machine instead of the Gateway's own. Empty reads locally. */
  gpuSsh?: string;
  /** The ssh command used for gpuSsh. Only tests change it. */
  ssh?: string;
};

/** A display device (PCI class 0x03) as sysfs describes it. */
type Card = { address: string; dir: string; vendor: string; device: string; revision: string; driver: string | null };

const SENSORS_TIMEOUT_MS = 3000;
const NVIDIA_SMI_TIMEOUT_MS = 2000;
const NVIDIA_SMI_ARGS = ["--query-gpu=pci.bus_id,temperature.gpu,temperature.memory,name", "--format=csv,noheader,nounits"];
const ADDRESS = /^(?:([0-9a-f]{4}|[0-9a-f]{8}):)?([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])$/u;
const DEVICE_ID = /^([0-9a-f]{4}):([0-9a-f]{4})$/u;
/** hwmon labels as people say them; any other label is shown as written, capitalised. */
const SENSOR_NAMES: Record<string, string> = { edge: "Edge", junction: "Junction", mem: "Memory", vram: "Memory", pkg: "Package" };
const PCI_IDS = ["usr/share/misc/pci.ids", "usr/share/hwdata/pci.ids", "usr/share/pci.ids"];
const AMDGPU_IDS = "usr/share/libdrm/amdgpu.ids";

const readText = (file: string) => fs.readFile(file, "utf8").then((text) => text.trim(), () => "");
const hexOf = (text: string) => text.toLowerCase().replace(/^0x/u, "");
const byNumber = (a: string, b: string) => Number(a.replace(/\D+/gu, "")) - Number(b.replace(/\D+/gu, ""));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `0000:03:00.0` from `03:00.0`, `0000:03:00.0` or nvidia-smi's `00000000:03:00.0`; null when it is no PCI address. */
export function normalAddress(text: string): string | null {
  const match = ADDRESS.exec(text.trim().toLowerCase());
  if (!match) return null;
  const domain = Number.parseInt(match[1] ?? "0", 16).toString(16).padStart(4, "0");
  return `${domain}:${match[2]}:${match[3]}.${match[4]}`;
}

/** Drops the maker from a model name: `NVIDIA GeForce RTX 4060` becomes `GeForce RTX 4060`. */
const withoutMaker = (name: string) => name.trim().replace(/^(?:AMD|NVIDIA|Intel(?:\(R\))?)\s+/iu, "").trim();

/** Every display device, in PCI address order. */
async function listCards(root: string): Promise<Card[]> {
  const devices = path.join(root, "sys/bus/pci/devices");
  const names = (await fs.readdir(devices).catch(() => [] as string[])).sort();
  const classes = await Promise.all(names.map((name) => readText(path.join(devices, name, "class"))));
  const display = names.filter((_, index) => /^0x03/iu.test(classes[index] ?? ""));
  return Promise.all(
    display.map(async (name) => {
      const dir = path.join(devices, name);
      const [vendor, device, revision, driver] = await Promise.all([
        readText(path.join(dir, "vendor")),
        readText(path.join(dir, "device")),
        readText(path.join(dir, "revision")),
        fs.readlink(path.join(dir, "driver")).then((link) => path.basename(link), () => null),
      ]);
      return { address: normalAddress(name) ?? name.toLowerCase(), dir, vendor: hexOf(vendor), device: hexOf(device), revision: hexOf(revision), driver };
    }),
  );
}

/** The card's hwmon temperature files with their names. Listing them does not wake a sleeping card. */
async function temperatureFiles(dir: string): Promise<{ label: string; file: string }[]> {
  const base = path.join(dir, "hwmon");
  const found: { label: string; file: string }[] = [];
  for (const hwmon of (await fs.readdir(base).catch(() => [] as string[])).filter((name) => /^hwmon\d+$/u.test(name)).sort(byNumber)) {
    const folder = path.join(base, hwmon);
    for (const input of (await fs.readdir(folder).catch(() => [] as string[])).filter((name) => /^temp\d+_input$/u.test(name)).sort(byNumber)) {
      const index = input.replace(/\D+/gu, "");
      const label = (await readText(path.join(folder, `temp${index}_label`))).toLowerCase();
      found.push({ label: label ? (SENSOR_NAMES[label] ?? label.charAt(0).toUpperCase() + label.slice(1)) : `Sensor ${index}`, file: path.join(folder, input) });
    }
  }
  return found;
}

/** Whole degrees, rounded down, from hwmon's millidegrees. */
const degreesOf = (text: string) => (/^-?\d+$/u.test(text) ? Math.floor(Number(text) / 1000) : null);
/** Whole degrees from nvidia-smi, which writes `N/A` or `[N/A]` for a sensor the card lacks. */
const wholeOf = (text: string) => (/^-?\d+(?:\.\d+)?$/u.test(text) ? Math.floor(Number(text)) : null);

type SmiCard = { core: number | null; memory: number | null; model: string | null };

/** nvidia-smi's CSV, one card per line: bus ID, core and memory temperature, name. */
export function parseNvidiaSmi(stdout: string): Map<string, SmiCard> {
  const cards = new Map<string, SmiCard>();
  for (const line of stdout.split("\n")) {
    const [bus = "", core = "", memory = "", ...name] = line.split(",").map((part) => part.trim());
    const address = normalAddress(bus);
    if (address) cards.set(address, { core: wholeOf(core), memory: wholeOf(memory), model: withoutMaker(name.join(", ")) || null });
  }
  return cards;
}

/** Model names from the lists most Linux systems carry, by `vendor:device:revision`. */
async function lookUpModels(root: string, wanted: { vendor: string; device: string; revision: string }[]): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  if (wanted.length === 0) return found;
  const lines = async (file: string) => (await fs.readFile(path.join(root, file), "utf8").catch(() => "")).split("\n");
  // libdrm's list tells an RX 7900 XTX from an XT by revision, which the PCI ID list cannot.
  const amd = new Map<string, string>();
  if (wanted.some((ids) => ids.vendor === "1002")) {
    for (const line of await lines(AMDGPU_IDS)) {
      const match = /^([0-9a-f]{4}),\s*([0-9a-f]{2}),\s*(.+?)\s*$/iu.exec(line);
      if (match) amd.set(`${match[1].toLowerCase()}:${match[2].toLowerCase()}`, match[3]);
    }
  }
  const pci = new Map<string, string>();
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
      // "AD107 [GeForce RTX 4060]": the product is the part in brackets.
      if (deviceLine) pci.set(`${vendor}:${deviceLine[1]}`, /\[([^\]]+)\]$/u.exec(deviceLine[2])?.[1] ?? deviceLine[2]);
    }
    break;
  }
  for (const ids of wanted) {
    const name = (ids.vendor === "1002" ? amd.get(`${ids.device}:${ids.revision}`) : undefined) ?? pci.get(`${ids.vendor}:${ids.device}`);
    found.set(`${ids.vendor}:${ids.device}:${ids.revision}`, name ? withoutMaker(name) : null);
  }
  return found;
}

/** The chosen cards, in the chosen order. An ID takes the first card with it that an earlier entry did not take, so listing it twice shows two such cards. */
function pickCards<C extends { address: string; vendor: string; device: string }>(cards: C[], gpus: GpuChoice[], where: string): { card: C | null; choice: GpuChoice; problem?: string }[] {
  const taken = new Set<C>();
  return gpus.map((choice) => {
    const address = normalAddress(choice.pci);
    const id = DEVICE_ID.exec(choice.pci.trim().toLowerCase());
    if (!address && !id) return { card: null, choice, problem: `"${choice.pci}" is neither a PCI address like 0000:03:00.0 nor an ID like 1002:744c` };
    const card = cards.find((other) => (address ? other.address === address : !taken.has(other) && other.vendor === id?.[1] && other.device === id?.[2]));
    if (!card) return { card: null, choice, problem: `No card ${choice.pci} ${where}` };
    taken.add(card);
    return { card, choice };
  });
}

/** Row names: the chosen label, else the model, else the address. Cards of one model are numbered in PCI order. */
function labelsOf(rows: { label?: string; model: string | null; address: string | null; pci?: string }[]): string[] {
  const names = rows.map((row) => row.label ?? row.model ?? `GPU ${row.address?.replace(/^0000:/u, "") ?? row.pci ?? ""}`.trim());
  const automatic = (index: number) => rows[index].label === undefined;
  const count = (name: string) => names.filter((other, index) => automatic(index) && other === name).length;
  const seen = new Map<string, number>();
  return names.map((name, index) => {
    if (!automatic(index) || count(name) < 2) return name;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    return `${name} #${seen.get(name)}`;
  });
}

/* --- Reading the cards of another machine over SSH --- */

/**
 * The remote machine's dump: one CARD line per display device, one TEMP line
 * per hwmon sensor (label last, as it may hold spaces), and IDS lines from
 * amdgpu.ids for the model names. `-` stands in for an empty field or a value
 * not read, so every line splits into fixed columns. A sleeping card's sensors
 * are listed but not read, so it is not woken.
 * A read stuck in the driver outlives the killed ssh and keeps the lock, so
 * later dumps answer BUSY instead of piling up behind it. A dump from another
 * Gateway waits up to 1 s for the lock.
 */
const REMOTE_DUMP = `if command -v flock >/dev/null 2>&1; then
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

type RemoteCard = { address: string; vendor: string; device: string; revision: string; driver: string; status: string; sensors: { label: string; value: string }[] };

/** Parses the remote dump: cards with their sensors, and model names by chip:revision. */
export function parseRemoteDump(text: string): { cards: RemoteCard[]; names: Map<string, string> } {
  const cards = new Map<string, RemoteCard>();
  const names = new Map<string, string>();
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

const REMOTE_TIMEOUT_MS = 5000;

/** One SSH round trip: the machine's display cards, their sensors and the name list. */
async function readRemote(options: GpuOptions): Promise<Gpu[]> {
  const target = options.gpuSsh ?? "";
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      options.ssh ?? "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "StrictHostKeyChecking=accept-new", target, "sh", "-s"],
      { maxBuffer: 1 << 18, timeout: REMOTE_TIMEOUT_MS, windowsHide: true },
      (error, out, err) => {
        if (!error) return resolve(String(out));
        // ssh puts its reason last on stderr, after any warnings; stdout is the remote dump, never an error.
        const said = String(err).split("\n").map((line) => line.trim()).filter(Boolean).pop();
        const why = (error as NodeJS.ErrnoException).code === "ENOENT" ? "ssh is not installed" : error.killed ? `no answer in ${REMOTE_TIMEOUT_MS / 1000} s` : (said ?? error.message);
        reject(new Error(`ssh ${target}: ${why}`));
      },
    );
    // An ssh that quits before reading the dump fails this write (EPIPE); its exit, above, already says why.
    child.stdin?.on("error", () => undefined).end(REMOTE_DUMP);
  });
  if (stdout.startsWith("BUSY")) throw new Error(`ssh ${target}: an earlier read of the sensors has not finished`);
  const { cards: found, names } = parseRemoteDump(stdout);
  const entries: { card: RemoteCard | null; choice?: GpuChoice; problem?: string }[] =
    options.gpus.length > 0 ? pickCards(found, options.gpus, `on ${target}`) : found.filter((card) => card.sensors.length > 0 || card.driver === "nvidia").map((card) => ({ card }));
  const rows = entries.map(({ card, problem }): Omit<Gpu, "label"> => {
    if (!card) return { address: null, model: null, hottest: null, sensors: [], asleep: false, error: problem };
    const base = { address: card.address, model: names.get(`${card.device}:${card.revision}`) ?? null, hottest: null, sensors: [] as Sensor[], asleep: false };
    if (card.status === "suspended") return { ...base, asleep: true };
    let sensors: Sensor[] = [];
    let error: string | undefined;
    if (card.sensors.length > 0) {
      sensors = card.sensors.map(({ label, value }) => ({ label, value: degreesOf(value) }));
    } else if (card.driver === "nvidia") {
      error = "Its driver is nvidia, and nvidia-smi only runs on the Gateway machine";
    } else {
      error = card.driver ? `Its driver (${card.driver}) reports no temperature` : "No driver is using it";
    }
    const values = sensors.flatMap((sensor) => (sensor.value === null ? [] : [sensor.value]));
    if (!error && values.length === 0) error = "Its sensors could not be read";
    return { ...base, sensors, hottest: values.length > 0 ? Math.max(...values) : null, ...(error ? { error } : {}) };
  });
  const labels = labelsOf(rows.map((row, index) => ({ ...row, label: entries[index].choice?.label, pci: entries[index].choice?.pci })));
  return rows.map((row, index) => ({ ...row, label: labels[index] }));
}

/**
 * Reads the cards' temperatures. Each call rescans the machine, so cards that
 * appear or lose their driver are noticed; model names are looked up once per card.
 */
export function gpuReader(options: GpuOptions): () => Promise<Gpu[]> {
  // One SSH at a time already: the Gateway method shares one read among its callers, and a read ends when ssh does.
  if (options.gpuSsh) return () => readRemote(options);
  const models = new Map<string, string | null>();
  /** A nvidia-smi that has not exited. Another is not started next to it: a stuck driver would pile them up. */
  let smiRunning: ChildProcess | undefined;
  /** Sensor reads that outlived their time. No new ones start until they finish, so blocked reads cannot pile up. */
  let stuck: Promise<unknown> | undefined;

  const runNvidiaSmi = () =>
    new Promise<Map<string, SmiCard>>((resolve, reject) => {
      if (smiRunning) return reject(new Error("nvidia-smi: an earlier run has not finished"));
      // A timer of our own, because a process stuck in the driver may not exit when killed.
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`nvidia-smi: no answer in ${NVIDIA_SMI_TIMEOUT_MS / 1000} s`));
      }, NVIDIA_SMI_TIMEOUT_MS);
      const child = execFile(options.nvidiaSmi, NVIDIA_SMI_ARGS, { maxBuffer: 1 << 16, windowsHide: true }, (error, stdout, stderr) => {
        clearTimeout(timer);
        if (!error) return resolve(parseNvidiaSmi(String(stdout)));
        const said = `${stdout}\n${stderr}`.split("\n").map((line) => line.trim()).find(Boolean);
        reject(new Error(`nvidia-smi: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "not installed" : (said ?? error.message)}`));
      });
      smiRunning = child;
      child.once("close", () => (smiRunning = undefined));
      child.once("error", () => (smiRunning = undefined));
    });

  async function read(): Promise<Gpu[]> {
    const cards = await listCards(options.root);
    const entries: { card: Card | null; choice?: GpuChoice; problem?: string }[] = options.gpus.length > 0 ? pickCards(cards, options.gpus, "in this machine") : cards.map((card) => ({ card }));

    const looked = await Promise.all(
      entries.map(async (entry) => {
        if (!entry.card) return { ...entry, asleep: false, files: [] as { label: string; file: string }[] };
        const [status, files] = await Promise.all([readText(path.join(entry.card.dir, "power/runtime_status")), temperatureFiles(entry.card.dir)]);
        return { ...entry, asleep: status === "suspended", files };
      }),
    );
    // Without a choice, show the cards that can report a temperature: not a virtual or BMC display.
    const shown = options.gpus.length > 0 ? looked : looked.filter((entry) => entry.files.length > 0 || entry.card?.driver === "nvidia");

    const needsSmi = shown.some((entry) => entry.card && !entry.asleep && entry.files.length === 0 && entry.card.driver === "nvidia");
    const smi = needsSmi ? await runNvidiaSmi().then((found) => ({ found }), (error: unknown) => ({ error: messageOf(error) })) : undefined;

    const ids = shown.flatMap((entry) => {
      if (entry.card) return [entry.card];
      const id = entry.choice ? DEVICE_ID.exec(entry.choice.pci.trim().toLowerCase()) : null;
      return id ? [{ vendor: id[1], device: id[2], revision: "" }] : [];
    });
    const unknown = ids.filter((card) => !models.has(`${card.vendor}:${card.device}:${card.revision}`));
    for (const [key, name] of await lookUpModels(options.root, unknown)) models.set(key, name);

    const rows = await Promise.all(
      shown.map(async (entry): Promise<Omit<Gpu, "label">> => {
        const { card } = entry;
        const id = !card && entry.choice ? DEVICE_ID.exec(entry.choice.pci.trim().toLowerCase()) : null;
        const listed = card ? models.get(`${card.vendor}:${card.device}:${card.revision}`) : id ? models.get(`${id[1]}:${id[2]}:`) : null;
        const base = { address: card?.address ?? null, model: listed ?? null, hottest: null, sensors: [] as Sensor[], asleep: false };
        if (!card) return { ...base, error: entry.problem };
        if (entry.asleep) return { ...base, asleep: true };
        let sensors: Sensor[] = [];
        let model = base.model;
        let error: string | undefined;
        if (entry.files.length > 0) {
          sensors = await Promise.all(entry.files.map(async ({ label, file }) => ({ label, value: degreesOf(await readText(file)) })));
        } else if (card.driver === "nvidia") {
          const found = smi && "found" in smi ? smi.found.get(card.address) : undefined;
          if (smi && "error" in smi) error = smi.error;
          else if (!found) error = "nvidia-smi does not list it";
          else {
            model = found.model ?? model;
            sensors = [{ label: "Core", value: found.core }, ...(found.memory === null ? [] : [{ label: "Memory", value: found.memory }])];
          }
        } else {
          error = card.driver ? `Its driver (${card.driver}) reports no temperature` : "No driver is using it";
        }
        const values = sensors.flatMap((sensor) => (sensor.value === null ? [] : [sensor.value]));
        if (!error && values.length === 0) error = "Its sensors could not be read";
        return { ...base, model, sensors, hottest: values.length > 0 ? Math.max(...values) : null, ...(error ? { error } : {}) };
      }),
    );
    const labels = labelsOf(rows.map((row, index) => ({ ...row, label: shown[index].choice?.label, pci: shown[index].choice?.pci })));
    return rows.map((row, index) => ({ ...row, label: labels[index] }));
  }

  /** A driver in trouble can block sensor reads; answer anyway, and wait for those reads before starting more. */
  return async () => {
    if (stuck) throw new Error("An earlier read of the sensors has not finished");
    const reading = read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        stuck = reading.catch(() => undefined).finally(() => (stuck = undefined));
        reject(new Error(`The sensors did not answer in ${SENSORS_TIMEOUT_MS / 1000} s`));
      }, SENSORS_TIMEOUT_MS);
    });
    try {
      return await Promise.race([reading, late]);
    } finally {
      clearTimeout(timer);
    }
  };
}
