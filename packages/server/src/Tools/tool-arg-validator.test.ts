import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateAndCoerceToolArgs } from "./tool-arg-validator.js";
import { ToolExecutor } from "./tool-executor.js";
import { toolRegistry } from "./tool-registry.js";
import { skillsGate } from "../Skills/skills-gate.js";
import { agentGate } from "../Agents/agent-gate.js";
import type { ToolDefinition, ToolParameterSchema } from "./tool-types.js";

describe("Stage 5 · Central Tool Argument Validator", () => {
  const sampleSchema: ToolParameterSchema = {
    type: "object",
    properties: {
      path: { type: "string" },
      startLine: { type: "integer" },
      weight: { type: "number" },
      lineNumbers: { type: "boolean" },
      tags: { type: "array" },
      meta: { type: "object" },
      mode: { type: "string", enum: ["fast", "deep"] },
    },
    required: ["path"],
  };

  it("validates missing required fields with actionable error messages", () => {
    const res = validateAndCoerceToolArgs("read_file", {}, sampleSchema);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("Invalid arguments for read_file");
      expect(res.error).toContain("missing required field 'path'");
      expect(res.error).toContain("expected string");
    }
  });

  it("safely coerces stringified booleans, integers, and numbers without mutating input", () => {
    const input = {
      path: "src/index.ts",
      startLine: "42",
      weight: "3.5",
      lineNumbers: "true",
      mode: "fast",
    };
    const res = validateAndCoerceToolArgs("read_file", input, sampleSchema);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.args).toEqual({
        path: "src/index.ts",
        startLine: 42,
        weight: 3.5,
        lineNumbers: true,
        mode: "fast",
      });
    }
    // Original object untouched
    expect(input.startLine).toBe("42");
    expect(input.lineNumbers).toBe("true");
  });

  it("rejects invalid primitive types, non-integer floats, empty numeric strings, bad enums, and non-object roots", () => {
    expect(validateAndCoerceToolArgs("read_file", "not-an-object", sampleSchema).ok).toBe(false);
    expect(validateAndCoerceToolArgs("read_file", ["a"], sampleSchema).ok).toBe(false);

    const badTypes = validateAndCoerceToolArgs(
      "read_file",
      {
        path: 123,
        startLine: "3.5",
        weight: "",
        lineNumbers: "yes",
        tags: "not-array",
        meta: [1, 2],
        mode: "invalid-mode",
      },
      sampleSchema,
    );
    expect(badTypes.ok).toBe(false);
    if (!badTypes.ok) {
      expect(badTypes.issues).toHaveLength(7);
      expect(badTypes.error).toContain("field 'path': expected string");
      expect(badTypes.error).toContain("field 'startLine': expected integer");
      expect(badTypes.error).toContain("field 'weight': expected number");
      expect(badTypes.error).toContain("field 'lineNumbers': expected boolean");
      expect(badTypes.error).toContain("field 'tags': expected array");
      expect(badTypes.error).toContain("field 'meta': expected object");
      expect(badTypes.error).toContain('expected one of ["fast", "deep"]');
    }
  });

  describe("ToolExecutor integration", () => {
    const TOOL_ID = "stage5_validation_probe";
    const handlerSpy = vi.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: JSON.stringify(args),
    }));

    beforeEach(() => {
      handlerSpy.mockClear();
      const probe: ToolDefinition = {
        id: TOOL_ID,
        name: TOOL_ID,
        displayName: "Validation Probe",
        description: "Test tool for central schema validation",
        category: "testing",
        sourceType: "dynamic",
        dangerLevel: "safe",
        authLevelRequired: 3,
        parameters: sampleSchema,
        handler: handlerSpy,
      };
      toolRegistry.register(probe, { overwrite: true });

      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-val",
        name: "ValidatorAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue([TOOL_ID]);
    });

    afterEach(() => {
      toolRegistry.unregister(TOOL_ID);
      vi.restoreAllMocks();
    });

    it("blocks invalid arguments before reaching handler side effects", async () => {
      const res = await ToolExecutor.execute("agent-val", TOOL_ID, { startLine: "not-int" });
      expect(res.success).toBe(false);
      expect(res.error).toContain(`Invalid arguments for ${TOOL_ID}`);
      expect(res.error).toContain("missing required field 'path'");
      expect(res.error).toContain("field 'startLine': expected integer");
      expect(handlerSpy).not.toHaveBeenCalled();
    });

    it("passes coerced scalar arguments cleanly to the handler", async () => {
      const res = await ToolExecutor.execute("agent-val", TOOL_ID, {
        path: "src/app.ts",
        startLine: "10",
        lineNumbers: "false",
      });
      expect(res.success).toBe(true);
      expect(handlerSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(res.output)).toEqual({
        path: "src/app.ts",
        startLine: 10,
        lineNumbers: false,
      });
    });
  });
});
