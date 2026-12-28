import { sapling } from "@method/sapling";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://parade.method.computer",
  integrations: [sapling()],
  server: { port: 4500 },
});
