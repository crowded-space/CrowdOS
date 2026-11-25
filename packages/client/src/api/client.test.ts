import { afterEach, describe, expect, it, vi } from "vitest";

import { apiClient, fetchJsonOrThrow } from "./client";

// Audit §2.7: the server answers Zod failures with
// { message: "Validation failed", details: [{ path, message }] }.
// The old readApiError kept only the message, so toasts showed
// "Validation failed" with zero field feedback.

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api error surfacing", () => {
  it("appends per-issue validation details to the error message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 400,
        json: async () => ({
          statusCode: 400,
          error: "Bad Request",
          message: "Validation failed",
          details: [
            { path: "instructionModuleId", message: "Invalid input: expected string, received null" },
          ],
        }),
      })),
    );

    await expect(
      fetchJsonOrThrow("/api/agents", { method: "POST", body: "{}" }, "Failed to create agent."),
    ).rejects.toThrow(/Validation failed \(instructionModuleId: Invalid input/);
  });

  it("keeps the plain message when the body carries no details array", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => ({ message: "Backend unavailable" }),
      })),
    );

    await expect(fetchJsonOrThrow("/api/agents", {}, "Failed.")).rejects.toThrow(/^Backend unavailable$/);
  });
});

// Audit LOW-7 (2026-11-18): getArtifacts used to catch every failure and
// resolve { artifacts: [] }, so the store's honest artifactsFetchError slot
// (fetchArtifacts) was unreachable and a failed diff fetch rendered as an
// empty list. It must propagate like getArtifact / getEventsRecent.
describe("getArtifacts error surfacing", () => {
  it("propagates a rejected network fetch instead of resolving an empty list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => { throw new Error("network down"); }),
    );

    await expect(apiClient.getArtifacts("run-1")).rejects.toThrow(/network down/);
  });

  it("propagates a non-OK response with the backend message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => ({ message: "Artifact store unavailable" }),
      })),
    );

    await expect(apiClient.getArtifacts("run-1")).rejects.toThrow(/Artifact store unavailable/);
  });
});
