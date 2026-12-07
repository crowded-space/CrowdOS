import { eq } from "drizzle-orm";
import { getDb } from "../../../shared/config/database.js";
import { compressedSummaries } from "../../../db/schema.js";
import { wrapUntrusted } from "../../../shared/core/untrusted-wrapper.js";
import { readLatestLocalSummary } from "../context-compactor.js";
import type { IContextMiddleware, MutableContextPacket, ContextBuildContext } from "../context-types.js";

export class HistoryCompressionMiddleware implements IContextMiddleware {
  readonly name = "HistoryCompressionMiddleware";
  readonly priority = 80;

  async process(packet: MutableContextPacket, ctx: ContextBuildContext): Promise<void> {
    const { channelId, userInput } = ctx;

    // 1. Avoid duplicate prompt if last message in history matches current userInput
    if (packet.history.length > 0) {
      const lastMsg = packet.history[packet.history.length - 1];
      if (lastMsg.role === "user") {
        const stripPrefix = (s: string) => s.replace(/^\[From @[^\]]+\]\s*/, "").trim();
        let candidate = stripPrefix(lastMsg.content.trim());
        const untrustedMatch = candidate.match(/^<untrusted\s+source="history">([\s\S]*)<\/untrusted>$/);
        if (untrustedMatch) {
          candidate = stripPrefix(
            untrustedMatch[1]
              .replace(/&lt;/g, "<")
              .replace(/&gt;/g, ">")
              .replace(/&amp;/g, "&")
          );
        }
        const trimmedInput = userInput.trim();
        if (candidate === trimmedInput || candidate === wrapUntrusted("history", trimmedInput)) {
          packet.history.pop();
        }
      }
    }

    // 2. Fetch cached summary local-first, then reconcile PG replica if available
    let localSummary: { summary: string; coversUpToSeq: number } | null = null;
    try {
      const local = await readLatestLocalSummary(ctx.workspaceId, channelId);
      if (local?.summary) {
        localSummary = { summary: local.summary, coversUpToSeq: local.coversUpToSeq };
      }
    } catch {
      // Ignored if local summary file is absent or unreadable
    }

    let pgSummary: { summary: string; coversUpToSeq: number } | null = null;
    try {
      const db = getDb();
      const summary = await db.query.compressedSummaries.findFirst({
        where: eq(compressedSummaries.channelId, channelId),
        orderBy: (table, { desc }) => [desc(table.coversUpToSeq), desc(table.createdAt)],
      });
      if (summary?.summary) {
        pgSummary = { summary: summary.summary, coversUpToSeq: summary.coversUpToSeq };
      }
    } catch {
      // Degrade silently when PG is offline or summary table is unavailable
    }

    const chosen =
      localSummary && pgSummary
        ? pgSummary.coversUpToSeq > localSummary.coversUpToSeq
          ? pgSummary
          : localSummary
        : localSummary ?? pgSummary;

    if (chosen) {
      // Include roster summary if available from ChannelAwarenessMiddleware
      const roster = (packet.metadata.rosterSummary as string) || "";
      const channelName = (packet.metadata.channelName as string) || channelId;
      const header = roster
        ? `[EARLIER CHANNEL DISCUSSION SUMMARY | Channel: #${channelName} | Participants: ${roster} | Covers seq <= ${chosen.coversUpToSeq}]`
        : `[EARLIER CHANNEL DISCUSSION SUMMARY | Channel: #${channelName} | Covers seq <= ${chosen.coversUpToSeq}]`;
      packet.systemPromptBlocks.push({
        id: "compressed_history_summary",
        priority: 76,
        content: `${header}\n${chosen.summary}`,
      });
    }
  }
}
