import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Guard } from "./safety/guard.js";
import { resolveToolRoot } from "./tool-root.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import type { ToolExecutionContext, ToolResult } from "./tool-types.js";

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function generateNaivePatch(filePath: string, before: string, after: string): string {
  if (before === after) return `--- a/${filePath}\n+++ b/${filePath}\n(no changes)`;
  const bLines = before.split("\n");
  const aLines = after.split("\n");
  let out = `--- a/${filePath}\n+++ b/${filePath}\n@@ -1,${bLines.length} +1,${aLines.length} @@\n`;
  let i = 0;
  let j = 0;
  while (i < bLines.length || j < aLines.length) {
    if (i < bLines.length && j < aLines.length && bLines[i] === aLines[j]) {
      out += ` ${bLines[i]}\n`;
      i++;
      j++;
    } else {
      if (i < bLines.length) { out += `-${bLines[i]}\n`; i++; }
      if (j < aLines.length) { out += `+${aLines[j]}\n`; j++; }
    }
  }
  return out;
}

export async function buildPatch(filePath: string, before: string, after: string): Promise<string> {
  try {
    const diffMod = await import("diff").catch(() => null);
    if (diffMod?.createTwoFilesPatch) {
      return diffMod.createTwoFilesPatch(filePath, filePath, before, after, "original", "modified");
    }
  } catch {}
  return generateNaivePatch(filePath, before, after);
}

/**
 * TOLS-02: FS mutation handlers must refuse once the executor's combined
 * caller/timeout signal has fired — the race may already have reported
 * failure, and a late mutation would still land on disk.
 */
export function assertNotAborted(ctx: ToolExecutionContext | undefined, toolId: string): void {
  if (ctx?.abortSignal?.aborted) {
    throw new Error(`Tool "${toolId}" aborted — refusing filesystem mutation after the executor race settled.`);
  }
}

async function journalCompensation(
  ctx: ToolExecutionContext | undefined,
  toolName: "write_file" | "edit_file",
  targetPath: string,
  existed: boolean,
  priorContent: string | null,
): Promise<void> {
  if (!ctx?.runId) return;
  try {
    const { runsGate } = await import("../Runs/runs-gate.js");
    const inverseOp = runsGate.buildCompensationInverse({ existed, priorContent, path: targetPath });
    await runsGate.addCompensation(ctx.runId, { toolName, targetPath, inverseOp }, ctx.workspaceId);
  } catch (jerr: any) {
    // RUN-004: journaling is best-effort but must never fail silently.
    console.warn(`[tools] compensation journal failed for ${targetPath}:`, jerr?.message || jerr);
  }
}

async function recordFsArtifact(
  ctx: ToolExecutionContext | undefined,
  toolName: "write_file" | "edit_file",
  targetPath: string,
  artifactType: "file" | "diff",
  beforeHash: string | null,
  afterHash: string,
  patch: string,
  finalContent: string,
): Promise<ToolResult["artifacts"] | undefined> {
  if (!ctx?.runId) return undefined;
  try {
    const { artifactsGate } = await import("../Artifacts/artifacts-gate.js");
    const row = await artifactsGate.create({
      runId: ctx.runId,
      workspaceId: ctx.workspaceId || "default",
      producerAgent: ctx.agentId,
      type: artifactType,
      path: targetPath,
      beforeHash,
      afterHash,
      patch,
      contentRef: finalContent.length > 20000 ? finalContent.slice(0, 20000) : finalContent,
      metadata: ctx.channelId ? { channelId: ctx.channelId } : undefined,
    });
    return [{
      type: artifactType,
      path: row?.path ?? targetPath,
      metadata: {
        artifactId: row?.id ?? "unpersisted",
        persisted: Boolean(row?.id),
        sourcePath: targetPath,
        beforeHash,
        afterHash,
      },
    }];
  } catch (err) {
    console.warn(`[tools] ${toolName} artifact store failed:`, (err as Error)?.message || err);
    return [{
      type: artifactType,
      path: targetPath,
      metadata: {
        artifactId: "unpersisted",
        persisted: false,
        sourcePath: targetPath,
        beforeHash,
        afterHash,
      },
    }];
  }
}

function emitSandboxUpdated(ctx: ToolExecutionContext | undefined, targetPath: string): void {
  globalBroker?.emit("sandbox:updated", {
    sandboxId: ctx?.workspaceId || "default-sandbox",
    workspaceId: ctx?.workspaceId || "default",
    path: targetPath,
    changeType: "modify",
    timestamp: new Date().toISOString(),
  });
}

function replaceExactOrNormalized(
  contentToSearch: string,
  targetContent: string,
  replacementContent: string,
  allowMultiple: boolean,
  targetPath: string,
  startLine?: number,
  endLine?: number,
): { modifiedSlice: string; replacedCount: number } | { error: string } {
  const occurrences = contentToSearch.split(targetContent).length - 1;
  if (occurrences >= 1) {
    if (occurrences > 1 && !allowMultiple) {
      return {
        error: `Target content found ${occurrences} times in ${targetPath}. Specify startLine/endLine or set allowMultiple: true to disambiguate.`,
      };
    }
    if (allowMultiple) {
      return { modifiedSlice: contentToSearch.split(targetContent).join(replacementContent), replacedCount: occurrences };
    }
    const idx = contentToSearch.indexOf(targetContent);
    return {
      modifiedSlice: contentToSearch.slice(0, idx) + replacementContent + contentToSearch.slice(idx + targetContent.length),
      replacedCount: 1,
    };
  }

  const normalizedSearch = contentToSearch.replace(/\r\n/g, "\n");
  const normalizedTarget = targetContent.replace(/\r\n/g, "\n");
  const normalizedReplacement = replacementContent.replace(/\r\n/g, "\n");
  const normOccurrences = normalizedSearch.split(normalizedTarget).length - 1;
  if (normOccurrences === 0) {
    return {
      error: `Target content not found in ${targetPath}${startLine ? ` (within lines ${startLine}-${endLine})` : ""}. Ensure whitespace and line numbers match exactly.`,
    };
  }
  if (normOccurrences > 1 && !allowMultiple) {
    return {
      error: `Target content found ${normOccurrences} times in ${targetPath}. Specify startLine/endLine or set allowMultiple: true to disambiguate.`,
    };
  }

  let modifiedSlice: string;
  if (allowMultiple) {
    modifiedSlice = normalizedSearch.split(normalizedTarget).join(normalizedReplacement);
  } else {
    const idx = normalizedSearch.indexOf(normalizedTarget);
    modifiedSlice =
      normalizedSearch.slice(0, idx) + normalizedReplacement + normalizedSearch.slice(idx + normalizedTarget.length);
  }
  if (contentToSearch.includes("\r\n")) {
    modifiedSlice = modifiedSlice.replace(/\n/g, "\r\n");
  }
  return { modifiedSlice, replacedCount: normOccurrences };
}

export async function writeFileHandler(args: Record<string, any>, ctx: ToolExecutionContext): Promise<ToolResult> {
  try {
    const targetPath = args?.path;
    const content = args?.content;
    if (typeof targetPath !== "string" || typeof content !== "string") {
      return { success: false, output: "", error: "write_file requires path and content" };
    }
    const resolved = await Guard.validatePath(targetPath, await resolveToolRoot(ctx));
    assertNotAborted(ctx, "write_file");

    let beforeContent: string | null = null;
    let existed = false;
    try {
      beforeContent = await fs.readFile(resolved, "utf8");
      existed = true;
    } catch {
      existed = false;
      beforeContent = null;
    }
    const beforeHash = beforeContent !== null ? sha256Hex(beforeContent) : null;

    // RUN-003: journal BEFORE mutating so a crash leaves a compensation row.
    await journalCompensation(ctx, "write_file", targetPath, existed, beforeContent);

    await fs.mkdir(path.dirname(resolved), { recursive: true });
    // TOLS-02: pass the combined caller/timeout signal into fs.writeFile.
    await fs.writeFile(resolved, content, { encoding: "utf8", signal: ctx?.abortSignal });

    const afterHash = sha256Hex(content);
    const patch = await buildPatch(targetPath, beforeContent ?? "", content);
    const artifacts = await recordFsArtifact(
      ctx,
      "write_file",
      targetPath,
      existed ? "diff" : "file",
      beforeHash,
      afterHash,
      patch,
      content,
    );
    emitSandboxUpdated(ctx, targetPath);

    return {
      success: true,
      output: `Successfully wrote file to ${targetPath}\n${patch}`.trim(),
      ...(artifacts ? { artifacts } : {}),
    };
  } catch (err: any) {
    return { success: false, output: "", error: err?.message || String(err) };
  }
}

export async function editFileHandler(args: Record<string, any>, ctx: ToolExecutionContext): Promise<ToolResult> {
  try {
    const targetPath = args?.path;
    const targetContent = args?.targetContent;
    const replacementContent = args?.replacementContent;
    const allowMultiple = Boolean(args?.allowMultiple);
    const startLine = args?.startLine as number | undefined;
    const endLine = args?.endLine as number | undefined;

    if (typeof targetPath !== "string" || typeof targetContent !== "string" || typeof replacementContent !== "string") {
      return { success: false, output: "", error: "edit_file requires path, targetContent, replacementContent" };
    }
    if (!targetContent) {
      return { success: false, output: "", error: "edit_file requires non-empty targetContent" };
    }
    if (startLine != null && endLine != null && endLine < startLine) {
      return { success: false, output: "", error: `Invalid line range: endLine (${endLine}) < startLine (${startLine})` };
    }

    const resolved = await Guard.validatePath(targetPath, await resolveToolRoot(ctx));
    assertNotAborted(ctx, "edit_file");

    const originalContent = await fs.readFile(resolved, "utf8");
    const beforeHash = sha256Hex(originalContent);

    let contentToSearch = originalContent;
    let prefix = "";
    let suffix = "";
    if (startLine || endLine) {
      const lines = originalContent.split("\n");
      const start = startLine ? Math.max(1, startLine) - 1 : 0;
      const end = endLine ? Math.min(lines.length, endLine) : lines.length;
      prefix = lines.slice(0, start).join("\n") + (start > 0 ? "\n" : "");
      contentToSearch = lines.slice(start, end).join("\n");
      suffix = (end < lines.length ? "\n" : "") + lines.slice(end).join("\n");
    }

    const replaced = replaceExactOrNormalized(
      contentToSearch,
      targetContent,
      replacementContent,
      allowMultiple,
      targetPath,
      startLine,
      endLine,
    );
    if ("error" in replaced) {
      return { success: false, output: "", error: replaced.error };
    }

    const finalContent = prefix + replaced.modifiedSlice + suffix;

    // RUN-003 (edit path): journal BEFORE mutating.
    await journalCompensation(ctx, "edit_file", targetPath, true, originalContent);

    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, finalContent, { encoding: "utf8", signal: ctx?.abortSignal });

    const afterHash = sha256Hex(finalContent);
    const diffText = await buildPatch(targetPath, originalContent, finalContent);
    const artifacts = await recordFsArtifact(
      ctx,
      "edit_file",
      targetPath,
      "diff",
      beforeHash,
      afterHash,
      diffText,
      finalContent,
    );
    emitSandboxUpdated(ctx, targetPath);

    return {
      success: true,
      output: `Edited ${targetPath} (${replaced.replacedCount} occurrence(s) replaced)\n${diffText}`.trim(),
      ...(artifacts ? { artifacts } : {}),
    };
  } catch (err: any) {
    return { success: false, output: "", error: err?.message || String(err) };
  }
}
