import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { gpuReader } from "./gpus.js";
import { getStats, readSettings } from "./stats.js";

export default definePluginEntry({
  id: "local-model-stats",
  name: "Local Model Stats",
  description: "Show the local model's speed and the GPU temperatures in the webchat context popover.",
  register(api) {
    const settings = readSettings(api.pluginConfig);
    const readGpus = gpuReader(settings);
    /** Several open browsers share one read of the model server and the sensors. */
    let running: ReturnType<typeof getStats> | undefined;

    // The browser can reach neither the model server, which listens on loopback only, nor the sensors.
    api.registerGatewayMethod(
      "local-model-stats.get",
      async () => {
        running ??= getStats(settings, readGpus).finally(() => {
          running = undefined;
        });
        return running;
      },
      { scope: "operator.read" },
    );
    /** Lets the browser tell a local chat from a cloud one, and whether to show speed, without reading anything. */
    api.registerGatewayMethod(
      "local-model-stats.settings",
      async () => ({ ok: true, providers: settings.providers, speed: settings.metricsUrl !== "" }),
      { scope: "operator.read" },
    );
  },
});
