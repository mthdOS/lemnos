import type { Site } from "@method/sapling";
import { Parade } from "./logo/parade";

/** Each name under `sections` is a file in `content/`. `index` is the first page, at `/`. */
const site: Site = {
  name: "Parade",
  logo: Parade,
  github: "mthdOS/parade",
  share: {
    title: "The agent framework by Method Computer",
    description: "Run a group of agents that share work across servers.",
  },
  sections: {
    Start: ["index", "quickstart", "how-it-works"],
    Actions: ["write-an-action", "results", "keys", "ask-a-person", "cancel", "database"],
    Swarms: ["write-an-agent", "run-workers", "crashes", "postgres", "ursula", "deploy"],
    "Going live": ["test", "checklist"],
    Reference: ["actions-api", "swarms-api", "errors", "rust"],
  },
};

export default site;
