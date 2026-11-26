import { describe, it, expect } from "vitest";
import { isSafeHttpUrl } from "./url-guard.js";

describe("url-guard isSafeHttpUrl", () => {
  it("accepts valid public http and https URLs", () => {
    expect(isSafeHttpUrl("http://example.com")).toBe(true);
    expect(isSafeHttpUrl("https://api.github.com/repos")).toBe(true);
    expect(isSafeHttpUrl("https://8.8.8.8/dns")).toBe(true);
    expect(isSafeHttpUrl("http://example.com.")).toBe(true);
    expect(isSafeHttpUrl("https://[2606:4700::1111]/")).toBe(true);
  });

  it("rejects non-http protocols", () => {
    expect(isSafeHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeHttpUrl("gopher://example.com")).toBe(false);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,test")).toBe(false);
  });

  it("rejects loopback and private networks", () => {
    expect(isSafeHttpUrl("http://localhost:8080")).toBe(false);
    expect(isSafeHttpUrl("http://sub.localhost:3000")).toBe(false);
    expect(isSafeHttpUrl("http://127.0.0.1:8080")).toBe(false);
    expect(isSafeHttpUrl("http://127.0.0.2:8080")).toBe(false);
    expect(isSafeHttpUrl("http://[::1]:8080")).toBe(false);
    expect(isSafeHttpUrl("http://0.0.0.0:8080")).toBe(false);
    expect(isSafeHttpUrl("http://10.0.0.1/test")).toBe(false);
    expect(isSafeHttpUrl("http://172.16.0.1/test")).toBe(false);
    expect(isSafeHttpUrl("http://172.31.255.255/test")).toBe(false);
    expect(isSafeHttpUrl("http://192.168.1.1/admin")).toBe(false);
    expect(isSafeHttpUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isSafeHttpUrl("http://localhost./")).toBe(false);
    expect(isSafeHttpUrl("http://sub.localhost./:3000")).toBe(false);
    expect(isSafeHttpUrl("http://[::ffff:127.0.0.1]/")).toBe(false);
    expect(isSafeHttpUrl("http://[::ffff:7f00:1]/")).toBe(false);
    expect(isSafeHttpUrl("http://[::]/")).toBe(false);
    expect(isSafeHttpUrl("http://2130706433/")).toBe(false);
    expect(isSafeHttpUrl("http://127.1/")).toBe(false);
    expect(isSafeHttpUrl("http://0x7f.0.0.1/")).toBe(false);
  });

  it("allows private addresses when allowPrivate is true", () => {
    expect(isSafeHttpUrl("http://localhost:8080/v1", true)).toBe(true);
    expect(isSafeHttpUrl("http://127.0.0.1:8080/v1", true)).toBe(true);
    expect(isSafeHttpUrl("http://192.168.1.1/v1", true)).toBe(true);
    expect(isSafeHttpUrl("http://[::ffff:127.0.0.1]/", true)).toBe(true);
  });

  it("SEC-04: allows public hostnames starting with fd/fc and blocks CGNAT 100.64.0.0/10 & IPv6 ULA/link-local", () => {
    expect(isSafeHttpUrl("https://fdic.gov/")).toBe(true);
    expect(isSafeHttpUrl("https://fcd.example/")).toBe(true);
    expect(isSafeHttpUrl("https://100.63.255.255/")).toBe(true);
    expect(isSafeHttpUrl("https://100.128.0.1/")).toBe(true);

    expect(isSafeHttpUrl("http://100.64.0.1/")).toBe(false);
    expect(isSafeHttpUrl("http://100.100.5.5/")).toBe(false);
    expect(isSafeHttpUrl("http://100.127.255.255/")).toBe(false);
    expect(isSafeHttpUrl("http://[::ffff:100.64.0.1]/")).toBe(false);
    expect(isSafeHttpUrl("http://[fc00::1]/")).toBe(false);
    expect(isSafeHttpUrl("http://[fd12:3456::1]/")).toBe(false);
    expect(isSafeHttpUrl("http://[fe80::1]/")).toBe(false);
  });
});
