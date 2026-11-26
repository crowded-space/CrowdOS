import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveAppProtocolFile } from "./app-protocol.js";
import {
  loadDesktopConfig,
  sanitizeRecentWorkspaceIds,
  saveDesktopConfig,
  saveDesktopConfigDebounced,
} from "./config-store.js";
import {
  buildOpenChannelDeepLink,
  isTrustedSender,
  registerIpcHandlers,
  type IpcEventLike,
} from "./ipc-handlers.js";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.CROWDOS_DEV;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("isTrustedSender", () => {
  it("allows app:, file:, and exact loopback http hosts", () => {
    assert.equal(isTrustedSender({ senderFrame: { url: "app://crowdos/index.html" } }), true);
    assert.equal(isTrustedSender({ senderFrame: { url: "file:///C:/app/dist/index.html" } }), true);
    assert.equal(isTrustedSender({ senderFrame: { url: "http://127.0.0.1:22077/" } }), true);
    assert.equal(isTrustedSender({ senderFrame: { url: "http://localhost:12077/portal" } }), true);
  });

  it("rejects attacker subdomains, non-http loopback, and malformed urls", () => {
    assert.equal(isTrustedSender({ senderFrame: { url: "http://localhost.attacker.example/" } }), false);
    assert.equal(isTrustedSender({ senderFrame: { url: "http://127.0.0.1.attacker.example/" } }), false);
    assert.equal(isTrustedSender({ senderFrame: { url: "https://localhost:22077/" } }), false);
    assert.equal(isTrustedSender({ senderFrame: { url: "https://evil.example/" } }), false);
    assert.equal(isTrustedSender({ senderFrame: { url: "not-a-valid-url" } }), false);
  });

  it("requires CROWDOS_DEV=1 when senderFrame.url is absent", () => {
    delete process.env.CROWDOS_DEV;
    assert.equal(isTrustedSender({ senderFrame: null }), false);
    process.env.CROWDOS_DEV = "1";
    assert.equal(isTrustedSender({ senderFrame: null }), true);
  });
});

describe("resolveAppProtocolFile", () => {
  const distDir = join(tmpdir(), "crowdos-client", "dist");

  it("resolves index and nested assets within clientDistDir", () => {
    assert.equal(resolveAppProtocolFile(distDir, "app://crowdos/"), resolve(distDir, "index.html"));
    assert.equal(
      resolveAppProtocolFile(distDir, "app://crowdos/assets/app.js"),
      resolve(distDir, "assets", "app.js"),
    );
  });

  it("blocks sibling directory prefix bypasses", () => {
    assert.equal(resolveAppProtocolFile(distDir, "app://crowdos/..%2fdist-evil/secret.txt"), null);
    assert.equal(resolveAppProtocolFile(distDir, "app://crowdos/%2e%2e%2fdist-evil/secret.txt"), null);
    assert.equal(resolveAppProtocolFile(distDir, "app://crowdos/%2e%2e%5cdist-evil%5csecret.txt"), null);
  });

  it("blocks path traversal escapes and non-app schemes", () => {
    assert.equal(resolveAppProtocolFile(distDir, "app://crowdos/%2e%2e%2f%2e%2e%2fetc/passwd"), null);
    assert.equal(resolveAppProtocolFile(distDir, "app://crowdos/%2e%2e%5c%2e%2e%5csecret.txt"), null);
    assert.equal(resolveAppProtocolFile(distDir, "http://127.0.0.1/index.html"), null);
  });
});

describe("IPC deep-link encoding and dialog schema hardening", () => {
  it("percent-encodes workspace and channel segments in deep links", () => {
    assert.equal(
      buildOpenChannelDeepLink("ch#2 test", "ws/1?a=b"),
      "crowdos://w/ws%2F1%3Fa%3Db/ch%232%20test",
    );
    assert.equal(buildOpenChannelDeepLink("ch/1?x=1"), "crowdos://c/ch%2F1%3Fx%3D1");
  });

  it("forwards encoded deep-links and strips passthrough dialog keys via IPC", async () => {
    const handlers = new Map<string, (event: IpcEventLike, payload: unknown) => Promise<unknown>>();
    const sentDeepLinks: Array<{ channel: string; payload: unknown }> = [];
    let capturedDialogOptions: Record<string, unknown> | null = null;

    registerIpcHandlers({
      ipcMain: {
        handle(channel, listener) {
          handlers.set(channel, listener as (event: IpcEventLike, payload: unknown) => Promise<unknown>);
        },
      },
      dialog: {
        async showOpenDialog(options) {
          capturedDialogOptions = options;
          return { canceled: false, filePaths: ["/safe/repo"] };
        },
        async showSaveDialog() {
          return { canceled: true };
        },
      },
      shell: { async openExternal() {} },
      NotificationCtor: class {
        show() {}
        on() {}
      },
      getBackend: () => ({ port: 12077, backendBaseUrl: "http://127.0.0.1:12077" }),
      getMainWindow: () => ({
        focus() {},
        webContents: {
          send(channel, payload) {
            sentDeepLinks.push({ channel, payload });
          },
        },
      }),
      logFile: join(tmpdir(), "crowdos-test.log"),
      isPackaged: true,
    });

    const trustedEvent: IpcEventLike = { senderFrame: { url: "app://crowdos/index.html" } };
    const openChannel = handlers.get("crowdos:windows:open-channel");
    assert.ok(openChannel);
    await openChannel(trustedEvent, { workspaceId: "ws/evil?x=1", channelId: "ch#hash" });
    assert.deepEqual(sentDeepLinks, [
      { channel: "crowdos:deep-link", payload: { url: "crowdos://w/ws%2Fevil%3Fx%3D1/ch%23hash" } },
    ]);

    const openDir = handlers.get("crowdos:dialog:openDirectory");
    assert.ok(openDir);
    await openDir(trustedEvent, {
      initialPath: "/repos/app",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "All", extensions: ["*"] }],
      arbitraryEvilFlag: true,
    });
    assert.deepEqual(capturedDialogOptions, {
      title: "Select Repository Root",
      defaultPath: "/repos/app",
      properties: ["openDirectory"],
    });
  });
});

describe("JumpList recentWorkspaceIds sanitization", () => {
  it("retains only [A-Za-z0-9_-]+ workspace ids", () => {
    const cleaned = sanitizeRecentWorkspaceIds([
      "ws_alpha-1",
      "crowdos",
      "bad --remote-debugging-port=9222",
      "../escape",
      "ws/slash",
      123,
      "ws_alpha-1",
    ]);
    assert.deepEqual(cleaned, ["ws_alpha-1", "crowdos"]);
  });
});

describe("saveDesktopConfig timer cancellation", () => {
  it("cancels a pending debounced save when saveDesktopConfig writes synchronously", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdos-cfg-"));
    tempDirs.push(dir);
    const configFile = join(dir, "config.json");

    saveDesktopConfigDebounced(configFile, { windowBounds: { width: 111, height: 111 } }, 40);
    saveDesktopConfig(configFile, { windowBounds: { width: 900, height: 700 } });

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 90));

    const persisted = loadDesktopConfig(configFile);
    assert.deepEqual(persisted.windowBounds, { width: 900, height: 700 });
  });
});
