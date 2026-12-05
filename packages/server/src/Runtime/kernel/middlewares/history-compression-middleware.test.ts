import { describe, it, expect } from "vitest";
import { HistoryCompressionMiddleware } from "./history-compression-middleware.js";
import { wrapUntrusted } from "../../../shared/core/untrusted-wrapper.js";
import type { MutableContextPacket, ContextBuildContext } from "../context-types.js";

describe("HistoryCompressionMiddleware trailing user-turn deduplication", () => {
  it("deduplicates trailing user turn wrapped in <untrusted source=\"history\"> and [From @...]", async () => {
    const prevWrap = process.env.UNTRUSTED_WRAP;
    process.env.UNTRUSTED_WRAP = "true";
    try {
      const mw = new HistoryCompressionMiddleware();
      const userInput = "Check <a> & <b>";
      const packet: MutableContextPacket = {
        history: [
          {
            role: "assistant",
            content: "Earlier reply",
            timestamp: new Date(1),
            isSelf: true,
          },
          {
            role: "user",
            content: `[From @Alice] ${wrapUntrusted("history", userInput)}`,
            timestamp: new Date(2),
            isSelf: false,
          },
        ],
        systemPromptBlocks: [],
        tools: [],
        visibleCapabilities: [],
        metadata: {},
      } as unknown as MutableContextPacket;

      await mw.process(packet, {
        channelId: "ch-1",
        userInput,
      } as unknown as ContextBuildContext);

      expect(packet.history).toHaveLength(1);
      expect(packet.history[0].role).toBe("assistant");
    } finally {
      if (prevWrap === undefined) delete process.env.UNTRUSTED_WRAP;
      else process.env.UNTRUSTED_WRAP = prevWrap;
    }
  });
});
