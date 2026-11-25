// audit MEDIUM-6: resume must honor the run row's recorded runtimeType.
// The socket harness's fake DB has no `runs` table, so a seeded-row end-to-end
// assertion is not expressible there; this test pins the validator used by all
// four resume delivery legs plus the fact that each leg actually forwards it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runtimeTypeFromString } from "./types.js";

describe("MEDIUM-6: validated resume runtime", () => {
  it("accepts only concrete runtime names; 'auto' and unknown values stay absent", () => {
    // Same set as queue/run-worker.ts KNOWN_RUNTIMES.
    expect(["conversational", "agentic", "swarm", "coding", "research"].map(runtimeTypeFromString))
      .toEqual(["conversational", "agentic", "swarm", "coding", "research"]);
    expect(runtimeTypeFromString("auto")).toBeUndefined();
    expect(runtimeTypeFromString("not-a-runtime")).toBeUndefined();
    expect(runtimeTypeFromString(null)).toBeUndefined();
  });

  it("forwards the validated row runtime on all four resume delivery legs", () => {
    const srcRoot = fileURLToPath(new URL("..", import.meta.url)); // packages/server/src/
    const socketSrc = readFileSync(join(srcRoot, "shared/sockets/register-socket-server.ts"), "utf8");
    const routesSrc = readFileSync(join(srcRoot, "routes/runs.ts"), "utf8");

    const socketResume = socketSrc.slice(
      socketSrc.indexOf('socket.on("run:resume"'),
      socketSrc.indexOf('socket.on("run:compensations:list"'),
    );
    const routesResume = routesSrc.slice(
      routesSrc.indexOf('app.post("/api/runs/:id/resume"'),
      routesSrc.indexOf('app.get("/api/runs/:id/compensations"'),
    );

    // One validation per handler; both queue + inline legs of each consume it.
    expect(socketResume).toContain("runtimeTypeFromString(run.runtimeType)");
    expect(routesResume).toContain("runtimeTypeFromString(run.runtimeType)");
    expect(socketResume.match(/explicitRuntime:/g)).toHaveLength(2);
    expect(routesResume.match(/explicitRuntime:/g)).toHaveLength(2);
  });
});
