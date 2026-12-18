import type { Gpu, GpuChoice } from "./gpus.js";

export type Settings = {
  /** Model providers whose chats show the rows. */
  providers: string[];
  /** The model server's metrics. Empty turns the speed row off. */
  metricsUrl: string;
  /** Cards to show, in this order. Empty shows every card that reports a temperature. */
  gpus: GpuChoice[];
  /** Read the cards over SSH from this machine instead of the Gateway's own. Empty reads locally. */
  gpuSsh: string;
  /** The ssh command used for gpuSsh. */
  ssh: string;
  /** Stands in for `/` when finding sysfs and the name lists. Only tests change this. */
  root: string;
  /** The nvidia-smi command. Only tests change this. */
  nvidiaSmi: string;
};

export type Speed = {
  /** Tokens per second over the requests the model server remembers; null when it has none. */
  average: number | null;
  /** How many requests the average covers. */
  requests: number;
  /** Tokens per second of the reply being generated now; null when idle. */
  live: number | null;
};

export type Stats = {
  ok: true;
  speed: Speed | null;
  gpus: Gpu[];
  /** Why `gpus` is empty. */
  gpuError?: string;
  /** Every problem in one line, for logs. */
  error?: string;
};

export const DEFAULT_PROVIDERS = ["vllm"];
export const DEFAULT_METRICS_URL = "http://127.0.0.1:8000/metrics";
const METRICS_TIMEOUT_MS = 2000;

export function readSettings(config: unknown, env: NodeJS.ProcessEnv = process.env): Settings {
  const given = (config ?? {}) as { providers?: unknown; metricsUrl?: unknown; gpus?: unknown; gpuSsh?: unknown; sshCommand?: unknown };
  const text = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value.trim() : fallback);
  const providers = Array.isArray(given.providers) ? given.providers.filter((item): item is string => typeof item === "string") : DEFAULT_PROVIDERS;
  const gpus = (Array.isArray(given.gpus) ? given.gpus : []).flatMap((item): GpuChoice[] => {
    const entry = (typeof item === "string" ? { pci: item } : (item ?? {})) as { pci?: unknown; label?: unknown };
    if (typeof entry.pci !== "string" || !entry.pci.trim()) return [];
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    return [{ pci: entry.pci.trim(), ...(label ? { label } : {}) }];
  });
  return {
    providers: providers.map((item) => item.trim().toLowerCase()).filter(Boolean),
    // An empty address is kept: it turns the speed row off.
    metricsUrl: text(env.LOCAL_MODEL_STATS_METRICS_URL, typeof given.metricsUrl === "string" ? given.metricsUrl.trim() : DEFAULT_METRICS_URL),
    gpus,
    gpuSsh: text(env.LOCAL_MODEL_STATS_GPU_SSH, typeof given.gpuSsh === "string" ? given.gpuSsh.trim() : ""),
    ssh: text(env.LOCAL_MODEL_STATS_SSH, typeof given.sshCommand === "string" && given.sshCommand.trim() ? given.sshCommand.trim() : "ssh"),
    root: text(env.LOCAL_MODEL_STATS_ROOT, "/"),
    nvidiaSmi: text(env.LOCAL_MODEL_STATS_NVIDIA_SMI, "nvidia-smi"),
  };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const round = (value: number) => Math.round(value * 10) / 10;

/**
 * Total tokens over total decode time, so a 21-token request at 247 tok/s
 * counts for 21 tokens and not for as much as a 4,000-token one.
 */
export function speedOf(metrics: unknown): Speed {
  const { requests, live } = (metrics ?? {}) as { requests?: unknown; live?: { tok_s?: unknown } | null };
  let tokens = 0;
  let ms = 0;
  let counted = 0;
  for (const request of Array.isArray(requests) ? requests : []) {
    const { engine_generated: generated, decode_ms: decode } = (request ?? {}) as { engine_generated?: unknown; decode_ms?: unknown };
    if (!finite(generated) || !finite(decode) || generated < 0 || decode <= 0) continue;
    tokens += generated;
    ms += decode;
    counted += 1;
  }
  const now = live?.tok_s;
  return { average: counted ? round((tokens / ms) * 1000) : null, requests: counted, live: finite(now) && now >= 0 ? round(now) : null };
}

async function readSpeed(url: string): Promise<Speed> {
  const reply = await fetch(url, { signal: AbortSignal.timeout(METRICS_TIMEOUT_MS), headers: { accept: "application/json" } });
  if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
  const body = await reply.text();
  return body.trimStart().startsWith("{") ? speedOf(JSON.parse(body)) : speedOfPrometheus(body);
}

/** vLLM, and servers that use its metric names, publish Prometheus text instead of the JSON request list. */
export function speedOfPrometheus(body: string): Speed {
  const sum = (name: string): number | null => {
    let total: number | null = null;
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
    live: running > 0 && finite(now) && now >= 0 ? round(now) : null,
  };
}

const reason = (error: unknown) => {
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error instanceof Error ? error.message : String(error)}${cause}`;
};

/** The speed and the cards stand alone: one failing leaves the other in the reply. */
export async function getStats(settings: Settings, readGpus: () => Promise<Gpu[]>): Promise<Stats> {
  const [speed, gpus] = await Promise.allSettled([settings.metricsUrl ? readSpeed(settings.metricsUrl) : Promise.resolve(null), readGpus()]);
  const cards = gpus.status === "fulfilled" ? gpus.value : [];
  const gpuError = gpus.status === "rejected" ? reason(gpus.reason) : cards.length === 0 ? "No graphics card reports a temperature" : undefined;
  const errors = [
    ...(speed.status === "rejected" ? [`speed: ${reason(speed.reason)}`] : []),
    ...(gpuError ? [`gpu: ${gpuError}`] : []),
    ...cards.flatMap((gpu) => (gpu.error ? [`gpu ${gpu.label}: ${gpu.error}`] : [])),
  ];
  return {
    ok: true,
    speed: speed.status === "fulfilled" ? speed.value : null,
    gpus: cards,
    ...(gpuError ? { gpuError } : {}),
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
  };
}
