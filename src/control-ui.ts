import type { ControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { installPopover } from "./popover.js";

// The object `defineControlUiPlugin` would return, written out: that helper only
// gives the type, and importing it would bundle OpenClaw's code into this file,
// so the build would differ with the OpenClaw it was built against.
const plugin: ControlUiPlugin = {
  id: "local-model-stats",
  activate(host) {
    return installPopover(host);
  },
};

export default plugin;
