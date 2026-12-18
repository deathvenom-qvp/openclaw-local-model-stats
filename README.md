<a href="https://www.buymeacoffee.com/deathvenom_qvp"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="41" width="174"></a>

# Local Model Stats for OpenClaw

<p align="center"><img src="docs/img/vibe-coded.svg" alt="VIBE CODED TO THE MAX" width="720"></p>

An [OpenClaw](https://github.com/openclaw/openclaw) plugin that adds the local
model's speed and the temperature of every graphics card to the webchat's
context popover (the popover behind the context ring beside the model picker),
in chats that use a local model.

![The context popover with a Speed row and one row per graphics card](docs/popover.png)

- **Speed**: average tokens per second over the requests the model server
  remembers, plus the current speed while a reply is being generated, for
  example `182 tok/s avg · 176 now`. The hover text says how many requests the
  average covers.
- **One row per graphics card**, named after the card's model, showing its
  hottest sensor, for example `Radeon RX 7900 XTX  92 C`. The hover text gives
  the card's PCI address and every sensor:
  `Edge 71 C · Junction 92 C · Memory 84 C`. A card in power saving shows
  `asleep` and is not woken to read it.

Chats on other providers are unchanged, and nothing is read for them.

## Requirements

- OpenClaw 2026.12.5 or newer (tested with 2026.12.8 and 2026.12.14).
- A Gateway running on Linux, on the machine that has the graphics cards. The
  temperatures come from that machine's `/sys`, so a Gateway on another
  machine sees none of its cards, unless `gpuSsh` points it at the machine
  that has them (see below).
- Supported cards:
  - **AMD** (`amdgpu` driver): edge, junction (hotspot) and memory sensors.
  - **NVIDIA** with NVIDIA's driver: core temperature, and memory temperature
    on cards that report it, read with `nvidia-smi` (installed with the
    driver).
  - **Any other card** whose driver publishes hwmon temperature sensors in
    sysfs, such as nouveau, radeon and some Intel cards.
- For the speed row, a model server with a metrics endpoint in one of these
  formats:
  - Prometheus text from **vLLM**, or from a server that uses vLLM's metric
    names. The average is `vllm:request_generation_tokens_sum` divided by
    `vllm:request_decode_time_seconds_sum`. A current speed appears only when
    the server also publishes a `radiance:decode_tokens_per_second` gauge.
  - JSON with a `requests` list (`engine_generated` tokens and `decode_ms`
    each) and an optional `live.tok_s`.

  For a model server without such an endpoint, set `metricsUrl` to `""` to
  hide the speed row. The temperatures work without it.

## Install

```sh
openclaw plugins install git:github.com/deathvenom-qvp/openclaw-local-model-stats@v0.2.1 --force --accept-capabilities
```

OpenClaw warns before installing a plugin from outside ClawHub. In a terminal
it asks whether to continue; `--force` confirms instead, and scripts and agents
need it. Review the source before confirming. The repository includes the built
plugin, so no build step is needed. Without `@v0.2.1` you get the newest
`main` instead of the release.

Then set `providers` to the providers whose chats should show the rows (see
[Settings](#settings)); only `vllm` is set by default. With the Gateway
running, the plugin starts at once; otherwise at the Gateway's next start.
Reload the webchat page to see the rows.

## Settings

All optional, under `plugins.entries.local-model-stats.config`. For example:

```sh
openclaw config set plugins.entries.local-model-stats.config.providers '["vllm", "my-server"]'
openclaw config set plugins.entries.local-model-stats.config.gpus '[{"pci": "03:00.0", "label": "Model card"}]'
```

In OpenClaw's default reload mode, changes apply without a Gateway restart:
OpenClaw reloads the plugin with the new settings. The webchat reads
`providers`, and whether to show the speed row, once per page, so reload the
page afterwards.

| Setting | Default | Meaning |
| --- | --- | --- |
| `providers` | `["vllm"]` | Model providers whose chats show the rows, as in the provider part of `provider/model`. |
| `metricsUrl` | `http://127.0.0.1:8000/metrics` | The model server's metrics. `""` hides the speed row. |
| `gpus` | every card that reports a temperature | The cards to show, in this order, each as `{ "pci": ..., "label": ... }`. |
| `gpuSsh` | `""` | Read the cards over SSH from this machine (an SSH host or `user@host`) instead of the Gateway's own, for when the cards live elsewhere. |

Each `gpus` entry names a card by its PCI address (`0000:03:00.0` or
`03:00.0`) or by its vendor and device ID (`1002:744c`). An ID picks the first
card with it, so listing an ID twice shows two such cards. `label` is the row
name; without it the row is named after the card's model. In
`openclaw.json` the settings look like this:

```json5
"local-model-stats": {
  "config": {
    "providers": ["vllm"],
    "metricsUrl": "http://127.0.0.1:8000/metrics",
    "gpus": [
      { "pci": "03:00.0", "label": "Model card" },
      { "pci": "10de:2882", "label": "Image card" }
    ]
  }
}
```

`lspci -nn | grep -Ei 'vga|3d|display'` lists the cards with their addresses
and IDs: in `03:00.0 VGA compatible controller [0300]: ... [1002:744c]`, the
address is `03:00.0` and the ID `1002:744c`.

Without `gpus`, cards that report no temperature (virtual displays, server
management chips) are left out, and a card whose sensors disappear drops out
of the list. A card listed in `gpus` always keeps its row, showing
`not available` with the reason in the hover text when it cannot be read.

With `gpuSsh` set, the cards are read from that machine instead: the Gateway
runs one `ssh <target> sh -s` round trip per read, which dumps its display
cards' hwmon sensors and its `amdgpu.ids` name list. The target must be
reachable key-only (`BatchMode`), as in `~/.ssh/config`. Model names come from
the remote machine's AMD list; NVIDIA cards there show a row without a
temperature, because `nvidia-smi` only runs on the Gateway machine. A sensor
read stuck in that machine's driver holds a lock (`flock`, in `/tmp`), so later
reads say `An earlier read of the sensors has not finished` instead of piling up.

## How it works

- The Gateway method `local-model-stats.get` (read-only, `operator.read`
  scope) reads the model server's metrics and the cards' sensors, because the
  browser can reach neither. The speed and the cards are read independently:
  with the model server stopped, the temperatures still show, so a card can be
  watched cooling down.
- `local-model-stats.settings` (read-only) tells the browser which providers
  count as local and whether to show the speed row.
- The browser asks every 2 seconds while a popover is open in a local chat,
  one request at a time, and stops when the popover closes or the tab is
  hidden. Several open browsers share one read. Until a popover is opened
  nothing is read.
- The average is total generated tokens divided by total decode time, so a
  short request counts less than a long one.
- Cards are found in `/sys/bus/pci/devices` by PCI class, and read from their
  hwmon sensor files. Temperatures are whole degrees, rounded down.
- A card bound to NVIDIA's driver with no hwmon sensors is read with one
  `nvidia-smi` run per poll, covering all such cards. `nvidia-smi` gets 2
  seconds, and a new run is not started while an earlier one is still alive,
  so a hung driver cannot pile up processes. A blocked sensor read gets 3
  seconds; after that the popover shows `GPU  not available` until the read
  finishes.
- A card whose runtime power state is `suspended` (common on laptops) is shown
  as `asleep` without reading its sensors or running `nvidia-smi`, either of
  which could wake it.
- Model names come from `nvidia-smi`, from libdrm's `amdgpu.ids` (which tells
  an RX 7900 XTX from an XT by revision), or from the PCI ID list
  (`pci.ids`). Without these lists the row is named after the card's address,
  for example `GPU 03:00.0`.
- The rows show only once the chat has a context ring, so not on the New Chat
  page and not before the chat's first reply.

## If the rows vanish after an OpenClaw update

OpenClaw has no plugin slot in this popover, so `src/popover.ts` finds it by
the host's markup. The names are constants at the top of that file:

| Constant | Value | Used for |
| --- | --- | --- |
| `POPOVER` | `section.context-usage__popover` | The element the rows are added to, as its last child. |
| `OPEN` | `details[open]` | The ancestor that tells whether the popover shows. The popover stays in the page after it closes. |
| `PANE` | `[id^="chat-panel-"]` | The pane, whose ID names its session (split view). If it stops matching, the selected session is used. |
| `HOST` | `context-usage__separator`, `context-usage__usage`, `context-usage__usage-row` | The host's classes, reused so the rows look like its own. If these change the rows still show, unstyled. |

The test also uses `summary.context-ring` (the ring that opens the popover)
and `.chat-controls__model-trigger` (the model picker). After an update, run
the tests: "local chat shows speed and one row per card" fails if `POPOVER` or
`OPEN` changed, and "rows look like the popover's own rows" fails if `HOST`
did. CI runs the tests every week against the newest OpenClaw.

Whether a chat is local comes from its session's `modelProvider`, in the
session list the page already holds.

## Development

```sh
npm ci --legacy-peer-deps
ln -s "$(npm root -g)/openclaw" node_modules/openclaw
npm run build
npm test
```

- Type checking and the tests need `node_modules/openclaw` to be an OpenClaw
  install. `--legacy-peer-deps` keeps npm from installing one, and the `ln`
  line links the one you run: an OpenClaw installed with `npm install -g`, as
  shown, or for a git install `~/.openclaw/git-install/openclaw`. Either way
  the linked folder holds `openclaw.mjs`. To test against another version, as
  CI does, install it in a folder of its own and link that:
  `npm install --prefix ../oc openclaw@<version>`, then
  `ln -sfn "$PWD/../oc/node_modules/openclaw" node_modules/openclaw`.
- `npm run build` type-checks, writes `dist/` and records the browser bundle's
  path in `openclaw.plugin.json`. Commit `dist/` with the source: `git:`
  installs use it as it is, and CI fails when it does not match the source. The
  build also writes `package/`, a folder to install with
  `openclaw plugins install --force --accept-capabilities ./package`.
- `npm test` (`test/run.sh`) does not build. It first calls the Gateway method
  directly, then starts a throwaway Gateway on port 18987 with its own state
  folder, a fake model server (18986), a fake metrics server (18985), a fake
  machine (sysfs tree, name lists and `nvidia-smi`) and a headless browser. It
  does not touch a running Gateway, a real model server or a real card.
  `BROWSER=<path>` picks the browser (default: Brave, Chrome or Chromium),
  `OPENCLAW_DIR=<dir>` the OpenClaw to test against, `KEEP_SHOTS=<dir>` keeps
  the screenshots and `KEEP_LOG=<file>` the Gateway log.
- Three environment variables on the Gateway process are for tests only:
  `LOCAL_MODEL_STATS_ROOT` stands in for `/` when finding sysfs and the name
  lists, `LOCAL_MODEL_STATS_NVIDIA_SMI` replaces the `nvidia-smi` command and
  `LOCAL_MODEL_STATS_SSH` the `ssh` command.
  `LOCAL_MODEL_STATS_METRICS_URL` overrides `metricsUrl`.

## License

MIT. See [LICENSE](LICENSE).
