// It goes out with the node, by its version.
import pkg from "../daemon/package.json" with { type: "json" };

export default {
  app: { name: "devpit-agents", identifier: "app.devpit.agents", version: pkg.version },
  // With its window closed it stays in the tray.
  runtime: { exitOnLastWindowClosed: false },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/main.ts" },
    copy: {
      "assets/tray-on.png": "assets/tray-on.png",
      "assets/tray-off.png": "assets/tray-off.png",
      "../../install/node.sh": "node.sh",
    },
    linux: { bundleCEF: false },
  },
};
