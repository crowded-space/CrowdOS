import type { AgentTool } from '@crowdspace/pi-core';
import { toolsGate } from '../../Tools/tools-gate.js';
import type { EventBroker } from '../../EventBroker/event-broker-gate.js';
import { DEFERRED_TOOL_IDS } from '../kernel/middlewares/tool-schema-middleware.js';

export interface PiToolBridgeContext {
  agentId: string;
  channelId: string;
  workspaceId: string;
  authorityLevel: number;
  broker: EventBroker;
  /** RUN-0 correlation for Approvals pause flow (APR-1) */
  runId?: string | null;
  /** Run cancellation signal (CAN-1): forwarded to ToolExecutor so long tools abort with the run. */
  abortSignal?: AbortSignal;
  /** §31/§5.4: true when running inside a stateless / L3 worker. */
  stateless?: boolean;
}

export class PiToolBridge {
  private static async executeViaGate(
    ctx: PiToolBridgeContext,
    toolName: string,
    rawArgs: Record<string, unknown> | undefined
  ) {
    const args = { ...(rawArgs ?? {}) };
    if (toolName === 'open_memory' || toolName === 'remember') {
      if (!args.agent_id) args.agent_id = ctx.agentId;
      if (!args.channel_id) args.channel_id = ctx.channelId;
    }

    const res = await toolsGate.execute(ctx.agentId, toolName, args, {
      channelId: ctx.channelId,
      workspaceId: ctx.workspaceId,
      abortSignal: ctx.abortSignal,
      runId: ctx.runId ?? undefined,
      broker: ctx.broker,
      stateless: ctx.stateless,
    } as unknown as Record<string, unknown>);

    return {
      success: res.success,
      output: res.output,
      error: res.error,
      durationMs: res.durationMs,
      artifacts: res.artifacts,
    };
  }

  static createCodingTools(ctx: PiToolBridgeContext): AgentTool[] {
    // All coding tools route through ToolExecutor (via toolsGate): workspace-rooted
    // path sandbox, Guard command policy, agent skill whitelist + authority level,
    // executor timeout with abort-driven process-tree kill (SEC-3).
    // APR-1: runId + broker forwarded so execute_bash ASK can pause WAITING_FOR_APPROVAL.
    const viaExecutor = (
      name: string,
      description: string,
      fallbackParameters: AgentTool['parameters']
    ): AgentTool => {
      const reg = toolsGate.get(name);
      return {
        name,
        description: reg?.description || description,
        parameters: (reg?.parameters as AgentTool['parameters']) ?? fallbackParameters,
        execute: (args) => PiToolBridge.executeViaGate(ctx, name, args),
      };
    };

    const readTool = viaExecutor('read_file',
      'Read the contents of a file inside your workspace sandbox (supports optional startLine, endLine, lineNumbers).',
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          startLine: { type: 'integer', description: 'Optional 1-based start line (inclusive).' },
          endLine: { type: 'integer', description: 'Optional 1-based end line (inclusive).' },
          lineNumbers: { type: 'boolean', description: 'Prefix lines with 1-based line numbers (default true when ranged).' },
        },
        required: ['path'],
      });

    const grepTool = viaExecutor('grep_files',
      'Search file contents inside your workspace sandbox using a regular expression.',
      {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression pattern to search for.' },
          path: { type: 'string', description: 'Optional relative subdirectory or file path.' },
          glob: { type: 'string', description: 'Optional glob filter (e.g. "*.ts").' },
          maxMatches: { type: 'integer', description: 'Max matching lines (default 100).' },
          caseSensitive: { type: 'boolean', description: 'Case-sensitive match (default true).' },
        },
        required: ['pattern'],
      });

    const globTool = viaExecutor('glob_files',
      'Find files inside your workspace sandbox matching a glob pattern.',
      {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern (e.g. "**/*.ts").' },
          path: { type: 'string', description: 'Optional relative starting directory.' },
          maxResults: { type: 'integer', description: 'Max file paths to return (default 200).' },
        },
        required: ['pattern'],
      });

    const editTool = viaExecutor('edit_file',
      'Perform a precision search-and-replace edit on an existing file in your workspace sandbox.',
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          targetContent: { type: 'string', description: 'Exact string to replace.' },
          replacementContent: { type: 'string', description: 'Replacement content.' },
          allowMultiple: { type: 'boolean', description: 'Replace all occurrences if true.' },
          startLine: { type: 'number', description: 'Optional 1-based start line.' },
          endLine: { type: 'number', description: 'Optional 1-based end line.' },
        },
        required: ['path', 'targetContent', 'replacementContent'],
      });

    const writeTool = viaExecutor('write_file',
      'Create a new file or completely overwrite an existing file inside your workspace sandbox.',
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          content: { type: 'string', description: 'Complete file text content.' },
        },
        required: ['path', 'content'],
      });

    const bashTool = viaExecutor('execute_bash',
      'Execute a shell command within the workspace sandbox. Subject to the command safety policy.',
      {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command string to run.' },
        },
        required: ['command'],
      });

    return [readTool, grepTool, globTool, editTool, writeTool, bashTool];
  }

  /**
   * Wrap native / dynamic / MCP tools from toolsGate for the agent into Pi's AgentTool format
   */
  static async createAgentCustomTools(ctx: PiToolBridgeContext): Promise<AgentTool[]> {
    const tools = await toolsGate.list();

    const agentTools: AgentTool[] = [];

    for (const tool of tools) {
      // Exclude base coding tools if already provided
      if (['read_file', 'grep_files', 'glob_files', 'edit_file', 'write_file', 'execute_bash'].includes(tool.name)) {
        continue;
      }
      // §21 conformance (§23): the Coding Runtime is a deliberate fork, but a
      // fork must not change the tool contract. Every other runtime receives the
      // DEFERRED set through open_detail discovery; injecting the FULL registry
      // here would have given Coding a different, larger tool surface than the
      // rest of the system — exactly the drift §23 calls a defect. The deferred
      // tools stay reachable: open_detail is part of the injected context tools,
      // and the base coding tools above are provided directly by this bridge.
      if (DEFERRED_TOOL_IDS.has(tool.name)) {
        continue;
      }

      agentTools.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as any,
        execute: (args) => PiToolBridge.executeViaGate(ctx, tool.name, args),
      });
    }

    return agentTools;
  }

  /**
   * §21 lazy expansion: wrap capability schemas expanded mid-run via open_detail
   * into AgentTool instances routed through ToolExecutor.
   */
  static createExpandedTools(
    ctx: PiToolBridgeContext,
    schemas: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  ): AgentTool[] {
    return schemas.map((schema) => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.inputSchema as AgentTool['parameters'],
      execute: (args) => PiToolBridge.executeViaGate(ctx, schema.name, args),
    }));
  }
}
