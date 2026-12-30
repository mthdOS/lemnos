import { appendFileSync } from "node:fs";

// A small, fixed set of synthetic answers exercises the scheduler without model credentials.
// Each digit is the verdict on one trial, in order, for the corresponding build.
export const answers = {
  "rename-symbol": { stable: "100", next: "111" },
  "preserve-timeout": { stable: "111", next: "110" },
};

export function fixture(log, fault) {
  return {
    async solve(input, key) {
      appendFileSync(log, `solve ${key}\n`);
      return JSON.stringify(input);
    },
    async grade(input, patch, key) {
      appendFileSync(log, `grade ${key}\n`);
      if (fault === "crash") process.kill(process.pid, "SIGKILL");
      if (
        fault === "outage" &&
        input.issue === "rename-symbol" &&
        input.build === "next" &&
        input.repeat === 1
      ) {
        throw new Error("Grader unavailable");
      }
      const { issue, build, repeat } = JSON.parse(patch);
      return answers[issue][build][repeat - 1] === "1";
    },
  };
}
