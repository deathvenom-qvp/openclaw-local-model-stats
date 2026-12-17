import type { Gpu } from "./gpus.js";
import type { Speed, Stats } from "./stats.js";

/** What `local-model-stats.get` answers. */
export type Reply = Stats;

/** One row of the popover: `key` changes when the row stands for something else. */
export type Row = { key: string; label: string; text: string; title: string };

const MISSING = "not available";
const PENDING = "…";
const whole = (value: number) => String(Math.round(value));

export function speedText(speed: Speed | null): string {
  if (!speed) return MISSING;
  if (speed.average === null) return speed.live === null ? "no requests yet" : `${whole(speed.live)} tok/s now`;
  return `${whole(speed.average)} tok/s avg${speed.live === null ? "" : ` · ${whole(speed.live)} now`}`;
}

export function speedTitle(speed: Speed | null): string {
  if (!speed) return "The model server did not answer";
  if (speed.requests === 0) return "";
  return `Average over the last ${speed.requests === 1 ? "request" : `${speed.requests} requests`}`;
}

export function speedRow(reply: Reply | null | undefined): Row {
  if (reply === undefined) return { key: "speed", label: "Speed", text: PENDING, title: "" };
  return { key: "speed", label: "Speed", text: speedText(reply?.speed ?? null), title: speedTitle(reply?.speed ?? null) };
}

export function gpuText(gpu: Gpu): string {
  if (gpu.asleep) return "asleep";
  return gpu.hottest === null ? MISSING : `${gpu.hottest} C`;
}

/** The card's name and address, then its sensors or why they are missing. */
export function gpuTitle(gpu: Gpu): string {
  const card = [gpu.model ?? (gpu.address ? "Unknown card" : ""), gpu.address ?? ""].filter(Boolean).join(" · ");
  const part = (sensor: { label: string; value: number | null }) => `${sensor.label} ${sensor.value === null ? "–" : `${sensor.value} C`}`;
  const detail = gpu.asleep
    ? "Powered down to save energy; not woken to read it"
    : gpu.hottest !== null
      ? gpu.sensors.map(part).join(" · ")
      : (gpu.error ?? "Its sensors could not be read");
  return [card, detail].filter(Boolean).join("\n");
}

const keyOf = (gpu: Gpu) => `gpu ${gpu.address ?? "-"} ${gpu.label}`;
const placeholder = (text: string, title: string): Row[] => [{ key: "gpu", label: "GPU", text, title }];

/**
 * One row per card. `undefined` is the wait for a first answer, shown with the
 * rows of `before` (the last answer) so they keep their place; `null` means
 * the Gateway did not answer.
 */
export function gpuRows(reply: Reply | null | undefined, before?: Reply | null): Row[] {
  if (reply === undefined) {
    const known = Array.isArray(before?.gpus) ? before.gpus : [];
    return known.length > 0 ? known.map((gpu) => ({ key: keyOf(gpu), label: gpu.label, text: PENDING, title: "" })) : placeholder(PENDING, "");
  }
  if (!reply) return placeholder(MISSING, "The Gateway did not answer");
  // A Gateway still running an older version of this plugin answers without `gpus`.
  const gpus = Array.isArray(reply.gpus) ? reply.gpus : [];
  if (gpus.length === 0) return placeholder(MISSING, reply.gpuError ?? "No graphics card reports a temperature");
  return gpus.map((gpu) => ({ key: keyOf(gpu), label: gpu.label, text: gpuText(gpu), title: gpuTitle(gpu) }));
}
