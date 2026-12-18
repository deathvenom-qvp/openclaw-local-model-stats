import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { gpuRows, speedRow, type Reply, type Row } from "./text.js";

/*
 * OpenClaw has no plugin slot inside the context popover (the one behind the
 * ring beside the model picker), so this adds its rows by the popover's own
 * markup. If an update changes that markup the rows go missing and nothing else
 * breaks. Checked in a browser on OpenClaw 2026.12.5 and 2026.12.8:
 *
 *   <div id="chat-panel-<encoded [pane, session key]>-conversation"> ...
 *     <details data-chat-native-picker open>      open only while it shows
 *       <summary class="context-ring">
 *       <div class="oc-overlay" popover="manual">
 *         <section class="context-usage__popover">   made on first open, then kept
 *           ...
 *           <div class="context-usage__usage" role="table">
 *             <div class="context-usage__usage-row" role="row">
 *               <span role="rowheader">Latest run</span><b role="cell">$0.00</b>
 */
const POPOVER = "section.context-usage__popover";
/** The popover stays in the page after it closes; this ancestor tells whether it shows. */
const OPEN = "details[open]";
/** Names the session a pane shows, for split view. Without it the selected session is used. */
const PANE = '[id^="chat-panel-"]';
/** The host's classes, reused so the rows follow its themes. */
const HOST = { separator: "context-usage__separator", table: "context-usage__usage", row: "context-usage__usage-row" };

const OURS = "local-model-stats";
const POLL_MS = 2000;

function element(tag: string, className: string, role?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (role) node.setAttribute("role", role);
  return node;
}

type Block = { root: HTMLElement; render: (reply: Reply | undefined | null, before: Reply | null | undefined) => void };
type Line = { row: HTMLElement; header: HTMLElement; cell: HTMLElement };

function makeBlock(showSpeed: boolean): Block {
  const root = element("div", OURS);
  const table = element("div", `${HOST.table} ${OURS}__table`, "table");
  table.setAttribute("aria-label", "Local model");
  const line = (name: string): Line => {
    const row = element("div", HOST.row, "row");
    row.dataset.localModelStats = name;
    const header = element("span", "", "rowheader");
    const cell = element("b", "", "cell");
    cell.translate = false;
    row.append(header, cell);
    table.append(row);
    return { row, header, cell };
  };
  /** Writes only what changed: every write wakes the page observer. */
  const set = (target: Line, row: Row) => {
    if (target.header.textContent !== row.label) target.header.textContent = row.label;
    if (target.cell.textContent !== row.text) target.cell.textContent = row.text;
    for (const node of [target.header, target.cell]) if (node.title !== row.title) node.title = row.title;
  };
  const speed = showSpeed ? line("speed") : undefined;
  /** One line per card, rebuilt only when the cards change. */
  let gpus: { key: string; line: Line }[] = [];
  root.append(element("div", HOST.separator), table);
  return {
    root,
    /** `undefined` before the first answer, `null` when the Gateway did not answer. */
    render(reply, before) {
      if (speed) set(speed, speedRow(reply));
      const rows = gpuRows(reply, before);
      if (rows.map((row) => row.key).join("\n") !== gpus.map((gpu) => gpu.key).join("\n")) {
        for (const gpu of gpus) gpu.line.row.remove();
        gpus = rows.map((row) => ({ key: row.key, line: line("gpu") }));
      }
      rows.forEach((row, index) => set(gpus[index].line, row));
    },
  };
}

export function installPopover(host: ControlUiHost): () => void {
  const blocks = new Map<Element, Block>();
  let providers: Set<string> | undefined;
  let showSpeed = true;
  let asking = false;
  let latest: Reply | undefined | null;
  /** The last answer, whose cards give the rows their places while a new one is awaited. */
  let before: Reply | undefined;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retired = false;

  /** Read once per page: after a settings change the page needs a reload, as the README says. */
  const learnProviders = async () => {
    if (providers || asking) return;
    asking = true;
    try {
      const reply = await host.request<{ providers?: unknown; speed?: unknown }>(`${OURS}.settings`);
      showSpeed = reply?.speed !== false;
      if (Array.isArray(reply?.providers)) providers = new Set(reply.providers.map((item) => String(item).toLowerCase()));
    } catch {
      // Asked again the next time a popover opens.
    } finally {
      asking = false;
    }
    if (providers) sync();
  };

  /** The session key a popover belongs to: its own pane's in split view, else the selected one. */
  const sessionKeyOf = (popover: Element): string => {
    const id = popover.closest(PANE)?.id ?? "";
    try {
      const named: unknown = JSON.parse(decodeURIComponent(id.replace(/^chat-panel-/u, "").replace(/-[a-z]+$/u, "")));
      if (Array.isArray(named) && typeof named[1] === "string" && named[1]) return named[1];
    } catch {
      // Not a pane ID this version understands.
    }
    return host.sessions.selectedKey;
  };

  const isLocal = (popover: Element): boolean => {
    if (!providers) return false;
    const key = host.sessions.normalizeKey(sessionKeyOf(popover));
    const session = host.sessions.rows.find((row) => host.sessions.normalizeKey(row.key) === key);
    const provider = session?.modelProvider?.trim().toLowerCase();
    return provider !== undefined && providers.has(provider);
  };

  const poll = async () => {
    timer = undefined;
    if (inFlight || retired || blocks.size === 0) return;
    inFlight = true;
    try {
      const reply = await host.request<Reply>(`${OURS}.get`);
      latest = reply?.ok ? reply : null;
    } catch {
      latest = null;
    }
    inFlight = false;
    if (latest) before = latest;
    for (const block of blocks.values()) block.render(latest, before);
    if (!retired && blocks.size > 0) timer = setTimeout(() => void poll(), POLL_MS);
  };

  /** Make the page match what should show now. Runs on every page change, so it stays cheap. */
  function sync(): void {
    if (retired) return;
    const showing = new Set<Element>();
    if (!document.hidden) {
      for (const popover of document.querySelectorAll(`${OPEN} ${POPOVER}`)) {
        if (!providers) void learnProviders();
        else if (isLocal(popover)) showing.add(popover);
      }
    }
    for (const [popover, block] of blocks) {
      if (showing.has(popover)) continue;
      block.root.remove();
      blocks.delete(popover);
    }
    for (const popover of showing) {
      let block = blocks.get(popover);
      if (!block) {
        block = makeBlock(showSpeed);
        // Numbers from an earlier opening would be stale; wait for a fresh answer.
        if (blocks.size === 0) latest = undefined;
        block.render(latest, before);
        blocks.set(popover, block);
      }
      // The host redraws parts of the popover; keep the rows last.
      if (block.root.parentElement !== popover || block.root.nextElementSibling) popover.append(block.root);
    }
    if (blocks.size === 0) {
      clearTimeout(timer);
      timer = undefined;
    } else if (!timer && !inFlight) {
      void poll();
    }
  }

  const observer = new MutationObserver(sync);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
  const unsubscribe = host.subscribe(sync);
  document.addEventListener("visibilitychange", sync);
  sync();

  const retire = () => {
    if (retired) return;
    retired = true;
    observer.disconnect();
    unsubscribe();
    document.removeEventListener("visibilitychange", sync);
    clearTimeout(timer);
    for (const block of blocks.values()) block.root.remove();
    blocks.clear();
  };
  host.signal.addEventListener("abort", retire, { once: true });
  return retire;
}
