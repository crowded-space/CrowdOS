import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compileGlobMatcher,
  globFilesHandler,
  grepFilesHandler,
  readFileHandler,
} from "./code-search-tools.js";
import { toolRegistry } from "./tool-registry.js";
import { classifyToolEffect } from "./tool-executor.js";
import type { ToolExecutionContext } from "./tool-types.js";

describe("Stage 5 · Ranged read_file, grep_files & glob_files", () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let outsideDir: string;
  let ctx: ToolExecutionContext;
  let prevWorkspaceDir: string | undefined;

  beforeEach(async () => {
    prevWorkspaceDir = process.env.WORKSPACE_DIR;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "crowdos-code-search-"));
    workspaceDir = path.join(tmpRoot, "ws-test");
    outsideDir = path.join(tmpRoot, "outside-secret");
    await fs.mkdir(path.join(workspaceDir, "src", "nested"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, ".git"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    process.env.WORKSPACE_DIR = tmpRoot;
    ctx = {
      agentId: "agent-1",
      channelId: "ch-1",
      workspaceId: "ws-test",
    };

    // Sample workspace files
    await fs.writeFile(
      path.join(workspaceDir, "src", "app.ts"),
      "line one alpha\nline two beta\nline three gamma\nline four delta\nline five epsilon\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(workspaceDir, "src", "nested", "util.ts"),
      "export function greet() {\n  return 'HELLO_NEEDLE';\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(workspaceDir, "src", "config.json"),
      '{"needle": "HELLO_NEEDLE"}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(workspaceDir, "src", "long-line.txt"),
      `prefix_${"x".repeat(400)}_NEEDLE_END\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(workspaceDir, "src", "binary.bin"),
      Buffer.from([0x48, 0x45, 0x4c, 0x00, 0x4e, 0x45, 0x45, 0x44, 0x4c, 0x45]),
    );

    // Blacklisted / skipped files containing the same search needle
    await fs.writeFile(path.join(workspaceDir, ".env"), "SECRET=HELLO_NEEDLE\n", "utf8");
    await fs.writeFile(path.join(workspaceDir, ".env.local"), "SECRET2=HELLO_NEEDLE\n", "utf8");
    await fs.writeFile(path.join(workspaceDir, "credentials.json"), '{"k":"HELLO_NEEDLE"}\n', "utf8");
    await fs.writeFile(path.join(workspaceDir, "server.pem"), "HELLO_NEEDLE\n", "utf8");
    await fs.writeFile(path.join(workspaceDir, "node_modules", "pkg", "index.ts"), "HELLO_NEEDLE\n", "utf8");
    await fs.writeFile(path.join(workspaceDir, ".git", "HEAD"), "HELLO_NEEDLE\n", "utf8");
    await fs.writeFile(path.join(outsideDir, "escaped.ts"), "OUTSIDE_SECRET_NEEDLE\n", "utf8");
  });

  afterEach(async () => {
    if (prevWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = prevWorkspaceDir;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  describe("tool registration & effect classification", () => {
    it("registers grep_files and glob_files as safe L3 read tools", () => {
      for (const name of ["read_file", "grep_files", "glob_files"]) {
        const def = toolRegistry.get(name);
        expect(def).toBeDefined();
        expect(def!.dangerLevel).toBe("safe");
        expect(def!.authLevelRequired).toBe(3);
        expect(classifyToolEffect(name, def)).toBe("read");
      }
    });
  });

  describe("ranged read_file", () => {
    it("preserves raw output for unranged { path } reads", async () => {
      const res = await readFileHandler({ path: "src/app.ts" }, ctx);
      expect(res.success).toBe(true);
      expect(res.output).toBe(
        "line one alpha\nline two beta\nline three gamma\nline four delta\nline five epsilon\n",
      );
    });

    it("returns 1-based numbered lines by default when startLine/endLine are provided", async () => {
      const res = await readFileHandler({ path: "src/app.ts", startLine: 2, endLine: 4 }, ctx);
      expect(res.success).toBe(true);
      expect(res.output).toBe("2: line two beta\n3: line three gamma\n4: line four delta");
    });

    it("honors explicit lineNumbers: false on ranged reads and lineNumbers: true on full reads", async () => {
      const rangedPlain = await readFileHandler(
        { path: "src/app.ts", startLine: 2, endLine: 3, lineNumbers: false },
        ctx,
      );
      expect(rangedPlain.success).toBe(true);
      expect(rangedPlain.output).toBe("line two beta\nline three gamma");

      const fullNumbered = await readFileHandler({ path: "src/app.ts", lineNumbers: true }, ctx);
      expect(fullNumbered.success).toBe(true);
      expect(fullNumbered.output.split("\n")).toEqual([
        "1: line one alpha",
        "2: line two beta",
        "3: line three gamma",
        "4: line four delta",
        "5: line five epsilon",
      ]);
    });

    it("rejects invalid line ranges and pre-aborted signals cleanly", async () => {
      const badOrder = await readFileHandler({ path: "src/app.ts", startLine: 4, endLine: 2 }, ctx);
      expect(badOrder.success).toBe(false);
      expect(badOrder.error).toContain("endLine (2) must be >= startLine (4)");

      const outOfBounds = await readFileHandler({ path: "src/app.ts", startLine: 99 }, ctx);
      expect(outOfBounds.success).toBe(false);
      expect(outOfBounds.error).toContain("exceeds file length");

      const ac = new AbortController();
      ac.abort();
      const aborted = await readFileHandler({ path: "src/app.ts" }, { ...ctx, abortSignal: ac.signal });
      expect(aborted.success).toBe(false);
      expect(aborted.error).toMatch(/aborted/i);
    });
  });

  describe("grep_files", () => {
    it("searches workspace text files while skipping .git, node_modules, blacklisted files, and binaries", async () => {
      const res = await grepFilesHandler({ pattern: "HELLO_NEEDLE" }, ctx);
      expect(res.success).toBe(true);
      expect(res.output).toContain("src/nested/util.ts:2:");
      expect(res.output).toContain("src/config.json:1:");
      expect(res.output).not.toContain(".env");
      expect(res.output).not.toContain("credentials.json");
      expect(res.output).not.toContain("server.pem");
      expect(res.output).not.toContain("node_modules");
      expect(res.output).not.toContain(".git");
      expect(res.output).not.toContain("binary.bin");
    });

    it("supports glob filter, caseSensitive: false, maxMatches cap, and 300-char line clipping", async () => {
      const globFiltered = await grepFilesHandler(
        { pattern: "hello_needle", glob: "*.ts", caseSensitive: false },
        ctx,
      );
      expect(globFiltered.success).toBe(true);
      expect(globFiltered.output).toContain("src/nested/util.ts:2:");
      expect(globFiltered.output).not.toContain("config.json");

      const capped = await grepFilesHandler({ pattern: "line ", path: "src/app.ts", maxMatches: 2 }, ctx);
      expect(capped.success).toBe(true);
      expect(capped.output).toContain("... [truncated at 2 matches]");

      const clipped = await grepFilesHandler({ pattern: "NEEDLE_END", path: "src/long-line.txt" }, ctx);
      expect(clipped.success).toBe(true);
      const matchLine = clipped.output.split("\n")[0];
      const contentPart = matchLine.slice(matchLine.indexOf(": ") + 2);
      expect(contentPart.length).toBeLessThanOrEqual(301);
      expect(contentPart.endsWith("…")).toBe(true);
    });

    it("blocks traversal, skips escaping/blacklisted symlinks, and obeys AbortSignal", async () => {
      const traversal = await grepFilesHandler({ pattern: "SECRET", path: "../../outside-secret" }, ctx);
      expect(traversal.success).toBe(false);
      expect(traversal.error).toMatch(/Access Denied/i);

      // Symlink tests (skip gracefully if host OS restricts symlink creation)
      let symlinkCreated = false;
      try {
        await fs.symlink(
          path.join(outsideDir, "escaped.ts"),
          path.join(workspaceDir, "src", "link-outside.ts"),
        );
        await fs.symlink(
          path.join(workspaceDir, ".env"),
          path.join(workspaceDir, "src", "link-env.txt"),
        );
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow symlinks
      }

      if (symlinkCreated) {
        const res = await grepFilesHandler({ pattern: "NEEDLE" }, ctx);
        expect(res.success).toBe(true);
        expect(res.output).not.toContain("OUTSIDE_SECRET_NEEDLE");
        expect(res.output).not.toContain("link-outside.ts");
        expect(res.output).not.toContain("link-env.txt");
      }

      const ac = new AbortController();
      ac.abort();
      const aborted = await grepFilesHandler({ pattern: "line" }, { ...ctx, abortSignal: ac.signal });
      expect(aborted.success).toBe(false);
      expect(aborted.error).toMatch(/aborted/i);
    });
  });

  describe("glob_files", () => {
    it("discovers matching workspace files while skipping node_modules, .git, and blacklisted files", async () => {
      const res = await globFilesHandler({ pattern: "**/*.ts" }, ctx);
      expect(res.success).toBe(true);
      expect(res.output.split("\n")).toEqual(["src/app.ts", "src/nested/util.ts"]);

      const braceRes = await globFilesHandler({ pattern: "src/*.{ts,json}" }, ctx);
      expect(braceRes.success).toBe(true);
      expect(braceRes.output.split("\n")).toEqual(["src/app.ts", "src/config.json"]);

      const allFiles = await globFilesHandler({ pattern: "**/*" }, ctx);
      expect(allFiles.success).toBe(true);
      expect(allFiles.output).not.toContain(".env");
      expect(allFiles.output).not.toContain("credentials.json");
      expect(allFiles.output).not.toContain("server.pem");
      expect(allFiles.output).not.toContain("node_modules");
      expect(allFiles.output).not.toContain(".git");
    });

    it("enforces maxResults, symlink containment, and AbortSignal", async () => {
      const capped = await globFilesHandler({ pattern: "**/*", maxResults: 2 }, ctx);
      expect(capped.success).toBe(true);
      expect(capped.output).toContain("... [truncated at 2 results]");

      let symlinkCreated = false;
      try {
        await fs.symlink(
          path.join(outsideDir, "escaped.ts"),
          path.join(workspaceDir, "src", "escape-link.ts"),
        );
        symlinkCreated = true;
      } catch {
        // Host OS without symlink privilege
      }
      if (symlinkCreated) {
        const res = await globFilesHandler({ pattern: "**/*.ts" }, ctx);
        expect(res.success).toBe(true);
        expect(res.output).not.toContain("escape-link.ts");
      }

      const ac = new AbortController();
      ac.abort();
      const aborted = await globFilesHandler({ pattern: "**/*.ts" }, { ...ctx, abortSignal: ac.signal });
      expect(aborted.success).toBe(false);
      expect(aborted.error).toMatch(/aborted/i);
    });

    it("compileGlobMatcher handles **, *, ?, and {a,b} patterns", () => {
      const m1 = compileGlobMatcher("src/**/*.ts");
      expect(m1("src/a.ts")).toBe(true);
      expect(m1("src/x/y/z.ts")).toBe(true);
      expect(m1("other/a.ts")).toBe(false);

      const m2 = compileGlobMatcher("*.{ts,tsx}");
      expect(m2("src/comp.tsx")).toBe(true);
      expect(m2("src/comp.js")).toBe(false);
    });
  });
});
