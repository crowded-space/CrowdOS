/// <reference types="node" />
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseToolCalls,
  stripToolCalls,
  ProviderEngineSchema,
  ModelModuleSchema,
  InstructionModuleSchema,
  ToolkitModuleSchema,
  ConstraintsModuleSchema,
  CapabilitiesModuleSchema,
  AgentStatusSchema,
  AgentRuntimeStateSchema,
  SwarmStateSchema,
  ConspiracyStateSchema,
  WorkspacePermissionsSchema,
  RuntimeConstraintsSchema,
  WorkspaceRuntimeStateSchema,
  SandboxStateSchema,
  AgentSpawnedEventSchema,
  AgentLifecycleEventSchema,
  EscalationEventSchema,
  SandboxUpdatedEventSchema,
  WorkspacePatchedEventSchema,
  RuntimeSnapshotEventSchema,
  RuntimeEvents as RootRuntimeEvents,
  isValidMode as rootIsValidMode,
} from '../index.js';
import { isValidMode, RuntimeEvents } from './events/index.js';

describe('@crowdspace/shared text-utils', () => {
  it('parseToolCalls extracts tool names and strips markdown json fences', () => {
    const input = [
      'Checking file:',
      '<call_tool name="read_file">```json\n{"path":"src/app.ts"}\n```</call_tool>',
      'Then running tests:',
      "<call_tool id='t2' name='run_command'>{\"cmd\":\"npm test\"}</call_tool>",
    ].join('\n');

    const calls = parseToolCalls(input);
    assert.deepEqual(calls, [
      { name: 'read_file', input: '{"path":"src/app.ts"}' },
      { name: 'run_command', input: '{"cmd":"npm test"}' },
    ]);

    // RegExp lastIndex must reset cleanly across calls.
    assert.deepEqual(parseToolCalls('<call_tool name="ping">{}</call_tool>'), [
      { name: 'ping', input: '{}' },
    ]);
  });

  it('parseToolCalls returns [] for empty or non-tool strings', () => {
    assert.deepEqual(parseToolCalls(''), []);
    assert.deepEqual(parseToolCalls('plain assistant response'), []);
  });

  it('parseToolCalls preserves triple backticks inside JSON string values and requires matched quotes', () => {
    const input = [
      '<call_tool name="write_file">```json\n{"content":"hello ```ts\\ncode\\n``` world"}\n```</call_tool>',
      '<call_tool name="mismatched\'>{"bad":true}</call_tool>',
    ].join('\n');

    const calls = parseToolCalls(input);
    assert.deepEqual(calls, [
      { name: 'write_file', input: '{"content":"hello ```ts\\ncode\\n``` world"}' },
    ]);
  });

  it('stripToolCalls removes full, self-closing, and stray closing tags', () => {
    assert.equal(stripToolCalls(''), '');
    assert.equal(
      stripToolCalls('Before <call_tool name="read_file">{"path":"a"}</call_tool> After'),
      'Before  After',
    );
    assert.equal(stripToolCalls('Done <call_tool name="noop" />'), 'Done');
    assert.equal(stripToolCalls('Trailing </call_tool>'), 'Trailing');
  });
});

describe('@crowdspace/shared runtime modes and events', () => {
  it('isValidMode accepts documented modes including swarm and rejects unknown values', () => {
    for (const valid of ['auto', 'conversational', 'agentic', 'coding', 'research', 'swarm', 'chat']) {
      assert.equal(isValidMode(valid), true, `expected ${valid} to be valid`);
    }
    for (const invalid of ['AUTO', '', null, undefined, 42, {}]) {
      assert.equal(isValidMode(invalid), false, `expected ${String(invalid)} to be invalid`);
    }
  });

  it('root @crowdspace/shared index re-exports RuntimeEvents and isValidMode', () => {
    assert.equal(RootRuntimeEvents, RuntimeEvents);
    assert.equal(rootIsValidMode, isValidMode);
  });

  it('RuntimeEvents exposes stable wire names', () => {
    assert.equal(RuntimeEvents.MESSAGE_NEW, 'message:new');
    assert.equal(RuntimeEvents.MESSAGE_STREAM, 'message:stream');
    assert.equal(RuntimeEvents.TOOL_OUTPUT_DELTA, 'tool:output_delta');
    assert.equal(RuntimeEvents.RUN_STATUS_CHANGED, 'run.status_changed');
    assert.equal(RuntimeEvents.APPROVAL_REQUESTED, 'approval.requested');
    assert.equal(RuntimeEvents.APPROVAL_DECIDED, 'approval.decided');
    assert.equal(RuntimeEvents.DELEGATION_START, 'delegation:start');
    assert.equal(RuntimeEvents.DELEGATION_COMPLETED, 'delegation:completed');
    assert.equal(RuntimeEvents.DIFF_CREATED, 'diff.created');
  });
});

describe('@crowdspace/shared Zod module and runtime contracts', () => {
  it('validates ProviderEngineSchema and ModelModuleSchema bounds & defaults', () => {
    assert.equal(ProviderEngineSchema.parse('anthropic'), 'anthropic');
    assert.equal(ProviderEngineSchema.safeParse('bedrock').success, false);

    const model = ModelModuleSchema.parse({
      id: 'mod-1',
      label: 'Default Model',
      provider: 'openai',
      modelName: 'gpt-5',
      temperature: 0.7,
      topP: 0.9,
      maxOutputTokens: 4096,
      maxRecentMessages: 20,
      compressionThreshold: 10000,
    });
    assert.deepEqual(model.stopSequences, []);
    assert.equal(model.enableCompression, true);

    assert.equal(
      ModelModuleSchema.safeParse({
        id: 'mod-bad',
        label: 'Bad Temp',
        provider: 'openai',
        modelName: 'gpt-5',
        temperature: 2.5,
        topP: 0.9,
        maxOutputTokens: 100,
        maxRecentMessages: 10,
        compressionThreshold: 1000,
      }).success,
      false,
    );
  });

  it('validates Instruction, Toolkit, Constraints, and Capabilities modules', () => {
    const inst = InstructionModuleSchema.parse({ id: 'i1', label: 'Base' });
    assert.deepEqual(inst.base, []);
    assert.equal(inst.runtimePatchable, false);

    const toolkit = ToolkitModuleSchema.parse({ id: 't1', label: 'FS', tools: ['read_file'] });
    assert.deepEqual(toolkit.tools, ['read_file']);

    const constraints = ConstraintsModuleSchema.parse({ id: 'c1', label: 'Safe' });
    assert.deepEqual(constraints.rules, []);
    assert.deepEqual(constraints.disallowedActions, []);

    const caps = CapabilitiesModuleSchema.parse({ id: 'cap1', label: 'Code' });
    assert.deepEqual(caps.skills, []);
    assert.deepEqual(caps.functionSchemas, []);
  });

  it('validates AgentRuntimeStateSchema, WorkspaceRuntimeStateSchema, Swarm, Conspiracy, and Sandbox schemas', () => {
    assert.equal(AgentStatusSchema.parse('executing'), 'executing');
    assert.equal(AgentStatusSchema.safeParse('crashed').success, false);

    const agentState = AgentRuntimeStateSchema.parse({
      sessionId: 'sess-1',
      agentId: 'agent-1',
      status: 'idle',
    });
    assert.deepEqual(agentState.overridesApplied, []);

    const perms = WorkspacePermissionsSchema.parse({});
    assert.deepEqual(perms, { network: false, shell: false, maxAgents: 8 });

    const rc = RuntimeConstraintsSchema.parse({});
    assert.deepEqual(rc, { networkAccess: false, shellExecution: true, memoryLimitMb: 512, cpuLimit: 1 });

    const ws = WorkspaceRuntimeStateSchema.parse({
      id: 'ws_1',
      name: 'Alpha',
      ownerId: 'user-1',
      status: 'ACTIVE',
      rootPath: '/tmp/ws_1',
      permissions: {},
      constraints: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    assert.deepEqual(ws.metadata, {});

    assert.equal(
      SwarmStateSchema.parse({
        swarmId: 'sw-1',
        name: 'Research',
        status: 'active',
        members: ['a1', 'a2'],
        activeTasksCount: 2,
        createdAt: '2026-01-01T00:00:00Z',
      }).status,
      'active',
    );

    assert.equal(
      ConspiracyStateSchema.parse({
        conspiracyId: 'con-1',
        topic: 'Plan',
        members: ['a1'],
        consensusReached: false,
        createdAt: '2026-01-01T00:00:00Z',
      }).consensusReached,
      false,
    );

    assert.equal(
      SandboxStateSchema.parse({
        sandboxId: 'sb-1',
        workspaceId: 'ws_1',
        status: 'idle',
        activeProcesses: [],
        memoryUsedMb: 64,
        cpuUsagePercent: 1.5,
        lastUpdated: '2026-01-01T00:00:00Z',
      }).status,
      'idle',
    );
  });

  it('validates shared event schemas and rejects invalid enum payloads', () => {
    const ts = '2026-01-01T00:00:00.000Z';

    assert.equal(
      AgentSpawnedEventSchema.parse({
        agentId: 'a1',
        name: 'Planner',
        level: 0,
        workspaceId: 'ws_1',
        timestamp: ts,
      }).level,
      0,
    );

    assert.equal(
      AgentLifecycleEventSchema.parse({
        agentId: 'a1',
        action: 'delegate',
        workspaceId: 'ws_1',
        timestamp: ts,
      }).action,
      'delegate',
    );
    assert.equal(
      AgentLifecycleEventSchema.safeParse({
        agentId: 'a1',
        action: 'unknown',
        workspaceId: 'ws_1',
        timestamp: ts,
      }).success,
      false,
    );

    assert.equal(
      EscalationEventSchema.parse({
        id: 'esc-1',
        type: 'loop_detected',
        agentId: 'a1',
        message: 'loop',
        timestamp: ts,
      }).type,
      'loop_detected',
    );

    assert.equal(
      SandboxUpdatedEventSchema.parse({
        sandboxId: 'sb-1',
        workspaceId: 'ws_1',
        path: 'src/index.ts',
        changeType: 'modify',
        timestamp: ts,
      }).changeType,
      'modify',
    );

    assert.deepEqual(
      WorkspacePatchedEventSchema.parse({
        workspaceId: 'ws_1',
        patch: { name: 'Renamed' },
        timestamp: ts,
      }).patch,
      { name: 'Renamed' },
    );

    const snapshot = RuntimeSnapshotEventSchema.parse({
      workspaces: [],
      agents: [],
      swarms: [],
      escalations: [],
      sandboxes: [],
      overrides: [],
      runtimeHealth: { status: 'healthy', timestamp: ts },
    });
    assert.equal(snapshot.runtimeHealth.status, 'healthy');
    assert.equal(
      RuntimeSnapshotEventSchema.safeParse({
        workspaces: [],
        agents: [],
        swarms: [],
        escalations: [],
        sandboxes: [],
        overrides: [],
        runtimeHealth: { status: 'down', timestamp: ts },
      }).success,
      false,
    );
  });
});
