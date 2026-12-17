# Changelog

## 0.2.0 (2026-12-17)

- One row per graphics card instead of one card picked by PCI ID. By default
  every card that reports a temperature is shown; the new `gpus` setting picks
  the cards, their order and their row names.
- NVIDIA cards on NVIDIA's driver are read with `nvidia-smi`. AMD cards, and
  any other card whose driver publishes hwmon temperature sensors (nouveau,
  radeon, some Intel cards), are read from sysfs.
- Rows are named after the card's model, from `nvidia-smi`, libdrm's
  `amdgpu.ids` or the PCI ID list. Cards of the same model are numbered.
- A card in power saving shows as `asleep` and is not woken to read it.
- A hanging `nvidia-smi` or a blocked sensor read no longer freezes the
  popover: the row shows `not available` and the hover text says why.
- An empty `metricsUrl` hides the speed row, for model servers without metrics.
- `providers` now defaults to `["vllm"]`.
- Removed `gpuPciId`. Use `gpus: [{ "pci": "1002:744c" }]` instead.

## 0.1.0 (2026-12-08)

- First version: the local model's speed and one AMD card's temperature in the
  webchat context popover.
