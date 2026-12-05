import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  X, Cpu, Layers, Brain, Hammer, ShieldAlert, 
  Sparkles, RefreshCw, CheckCircle2, AlertCircle, Plus, 
  Trash2, Eye, Play, Sliders, FileCode, Check
} from 'lucide-react';
import { useCrowdOSStore } from '@/stores/crowd-os-store';
import { useShallow } from 'zustand/react/shallow';
import { resolveApiUrl } from '@/src/api/client';
import { useToast } from '@/components/ui/ToastProvider';
import { xrayModelLabel } from './xray-labels';
import AgentAvatar from '@/components/ui/AgentAvatar';

interface AgentStudioModalProps {
  agentId: string | null;
  open: boolean;
  onClose: () => void;
}

export default function AgentStudioModal({ agentId, open, onClose }: AgentStudioModalProps) {
  const { 
    agents, 
    modelModules, 
    instructionModules, 
    toolkitModules, 
    constraintsModules,
    fetchWorkspaces,
  } = useCrowdOSStore(useShallow(s => ({
    agents: s.agents,
    modelModules: s.modelModules,
    instructionModules: s.instructionModules,
    toolkitModules: s.toolkitModules,
    constraintsModules: s.constraintsModules,
    fetchWorkspaces: s.fetchWorkspaces,
  })));

  const { showSuccess, showError, showInfo } = useToast();

  // Only rack + xray render below. A 'patch' variant lingered in the type
  // with no button or panel behind it — dead UI, removed.
  const [activeTab, setActiveTab] = useState<'rack' | 'xray'>('rack');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Manifest load failure: a failed read must not masquerade as an empty
  // rack. The rack renders store catalogs (honest empty when truly empty);
  // this surfaces only the fetch failure with a retry.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Manifest State
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [selectedInstructionIds, setSelectedInstructionIds] = useState<string[]>([]);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [availableSkills, setAvailableSkills] = useState<any[]>([]);
  const [resolvedTools, setResolvedTools] = useState<any[]>([]);
  const [selectedToolkitId, setSelectedToolkitId] = useState<string>('');
  const [selectedConstraintsId, setSelectedConstraintsId] = useState<string>('');

  // X-Ray Prompt Inspector State
  const [inspecting, setInspecting] = useState(false);
  const [testUserInput, setTestUserInput] = useState('Please review the current system state and suggest the next step.');
  const [inspectionResult, setInspectionResult] = useState<any>(null);

  const agent = agents.find(a => a.id === agentId);

  // Fetch complete manifest & available skills on modal open or agent switch
  useEffect(() => {
    setSelectedModelId('');
    setSelectedInstructionIds([]);
    setSelectedSkillIds([]);
    setResolvedTools([]);
    setSelectedToolkitId('');
    setSelectedConstraintsId('');
    setInspectionResult(null);
    if (!open || !agentId) return;

    let cancelled = false;
    const loadData = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const manifestRes = await fetch(resolveApiUrl(`/api/studio/agents/${agentId}/manifest`));
        if (!manifestRes.ok) {
          throw new Error('Manifest read failed (HTTP ' + manifestRes.status + ').');
        }
        const data = await manifestRes.json();
        if (cancelled) return;
        if (data.slots?.model) setSelectedModelId(data.slots.model.id);
        if (data.slots?.instructionStack) {
          setSelectedInstructionIds(data.slots.instructionStack.map((s: any) => s.moduleId));
        }
        if (data.slots?.skills) {
          setSelectedSkillIds(data.slots.skills.map((s: any) => s.id));
        }
        if (data.slots?.tools) setResolvedTools(data.slots.tools);
        if (data.slots?.toolkit) setSelectedToolkitId(data.slots.toolkit.id);
        if (data.slots?.constraints) setSelectedConstraintsId(data.slots.constraints.id);

        const skillsRes = await fetch(resolveApiUrl('/api/skills'));
        if (!skillsRes.ok) {
          throw new Error('Skills catalog read failed (HTTP ' + skillsRes.status + ').');
        }
        const skillsData = await skillsRes.json();
        if (cancelled) return;
        setAvailableSkills(skillsData);
      } catch (err) {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Failed to load the agent manifest.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadData();
    return () => { cancelled = true; };
  }, [open, agentId, reloadKey]);

  // Run X-Ray Inspection
  const handleInspectPrompt = async () => {
    if (!agentId) return;
    setInspecting(true);
    try {
      const res = await fetch(resolveApiUrl('/api/studio/inspect-prompt'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId,
          userInput: testUserInput,
          runtimeType: 'agentic',
        }),
      });

      if (res.ok) {
        const result = await res.json();
        setInspectionResult(result);
        showSuccess('Context Assembled', `Compiled ${result.tokenEstimate || 0} estimated tokens.`);
      } else {
        const err = await res.json();
        showError('Inspection Failed', err.message || 'Error running prompt inspection.');
      }
    } catch (err: any) {
      showError('Inspection Failed', err.message);
    } finally {
      setInspecting(false);
    }
  };

  // Save Slot Manifest
  const handleSaveManifest = async () => {
    if (!agentId) return;
    setSaving(true);
    try {
      const res = await fetch(resolveApiUrl(`/api/studio/agents/${agentId}/manifest`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelModuleId: selectedModelId || undefined,
          instructionModuleIds: selectedInstructionIds,
          skillIds: selectedSkillIds,
          toolkitModuleId: selectedToolkitId || undefined,
          constraintsModuleId: selectedConstraintsId || undefined,
        }),
      });

      if (res.ok) {
        showSuccess('Manifest Committed', `Updated modular slot configuration for @${agent?.name}.`);
        await fetchWorkspaces();
        onClose();
      } else {
        const err = await res.json();
        showError('Save Failed', err.message || 'Failed to save manifest.');
      }
    } catch (err: any) {
      showError('Save Failed', err.message);
    } finally {
      setSaving(false);
    }
  };

  if (!open || !agent) return null;

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
        <motion.div 
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96 }}
          transition={{ duration: 0.15 }}
          className="bg-[#0e0e11] border border-zinc-800 w-full max-w-4xl max-h-[90vh] rounded-xl flex flex-col shadow-2xl overflow-hidden font-sans text-xs text-zinc-200"
        >
          {/* Header */}
          <div className="p-4 border-b border-zinc-800/80 bg-zinc-950 flex items-center justify-between select-none">
            <div className="flex items-center gap-3">
              <AgentAvatar avatar={agent.avatar} level={agent.level} size="md" />
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-zinc-100 font-sans">
                    Agent Studio: @{agent.name}
                  </h2>
                  <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-[9.5px] font-mono text-zinc-400">
                    Tier L{agent.level ?? 3}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-[9.5px] font-mono text-emerald-400">
                    {agent.species || 'Cognitive Node'}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500 mt-0.5 font-sans">
                  Modular slot-based cognitive rack. Hot-swap instructions, skills, models, and tools with zero downtime.
                </p>
              </div>
            </div>

            {/* Navigation Tabs */}
            <div className="flex items-center gap-1.5 bg-zinc-900/80 p-1 rounded-lg border border-zinc-800">
              <button
                onClick={() => setActiveTab('rack')}
                className={`px-2.5 py-1 rounded-md text-[10.5px] font-medium transition cursor-pointer flex items-center gap-1.5 ${
                  activeTab === 'rack' ? 'bg-indigo-600 text-white font-semibold' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Layers size={12} />
                <span>Modular Rack</span>
              </button>
              <button
                onClick={() => {
                  setActiveTab('xray');
                  if (!inspectionResult) handleInspectPrompt();
                }}
                className={`px-2.5 py-1 rounded-md text-[10.5px] font-medium transition cursor-pointer flex items-center gap-1.5 ${
                  activeTab === 'xray' ? 'bg-indigo-600 text-white font-semibold' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Eye size={12} />
                <span>Context X-Ray</span>
              </button>
              <button
                onClick={onClose}
                className="p-1 rounded text-zinc-500 hover:text-zinc-300 transition cursor-pointer ml-1"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          {/* Body Content */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {loadError && (
              <div role="alert" className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-[12px] leading-relaxed text-rose-200 flex items-start gap-2">
                <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">Could not load the agent manifest</p>
                  <p className="mt-0.5 break-words text-rose-200/90">{loadError} The rack below shows store catalogs only.</p>
                  <button
                    type="button"
                    onClick={() => setReloadKey((k) => k + 1)}
                    className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg border border-rose-400/40 px-2.5 py-1 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/20 transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    <span>Retry load</span>
                  </button>
                </div>
              </div>
            )}
            {activeTab === 'rack' && (
              <div className="space-y-4">
                {/* 1. MODEL SLOT */}
                <div className="p-3.5 bg-zinc-950/60 border border-zinc-850 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between pb-1.5 border-b border-zinc-900">
                    <div className="flex items-center gap-2">
                      <Cpu size={14} className="text-emerald-400" />
                      <span className="font-medium text-zinc-200 text-[13px]">
                        Model
                      </span>
                    </div>
                    <span className="text-[10px] text-zinc-500 font-mono">
                      Active: {modelModules.find(m => m.id === selectedModelId)?.name || 'Unassigned'}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-[11px] text-zinc-400 font-medium block">Model module</label>
                      <select
                        value={selectedModelId}
                        onChange={(e) => setSelectedModelId(e.target.value)}
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-zinc-200 text-xs font-mono outline-none focus:border-zinc-700 cursor-pointer"
                      >
                        <option value="">No model (unassigned)</option>
                        {modelModules.map(m => (
                          <option key={m.id} value={m.id}>{m.name} ({m.provider})</option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-end">
                      <div className="text-[10.5px] text-zinc-500 leading-relaxed font-sans">
                        Configured parameters, temperature, and API credentials are bound to this model profile.
                      </div>
                    </div>
                  </div>
                </div>

                {/* 2. INSTRUCTION STACK SLOT */}
                <div className="p-3.5 bg-zinc-950/60 border border-zinc-850 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between pb-1.5 border-b border-zinc-900">
                    <div className="flex items-center gap-2">
                      <Layers size={14} className="text-indigo-400" />
                      <span className="font-medium text-zinc-200 text-[13px]">
                        Instructions <span className="tnum text-[11px] text-zinc-500">({selectedInstructionIds.length})</span>
                      </span>
                    </div>
                  </div>

                  {/* Active Layers List */}
                  <div className="space-y-1.5">
                    {selectedInstructionIds.length === 0 ? (
                      <div className="p-3 bg-zinc-900/30 border border-dashed border-zinc-800 rounded-lg text-center text-zinc-550 text-[11px]">
                        No modular instruction layers assigned. Using agent default base prompt.
                      </div>
                    ) : (
                      selectedInstructionIds.map((instId, index) => {
                        const mod = instructionModules.find(m => m.id === instId);
                        return (
                          <div 
                            key={instId}
                            className="p-2.5 bg-zinc-900/50 border border-zinc-800/80 rounded-lg flex items-center justify-between gap-2"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-5 h-5 rounded bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 font-mono text-[10px] flex items-center justify-center font-bold">
                                {index + 1}
                              </span>
                              <div className="min-w-0">
                                <span className="font-semibold text-zinc-200 text-xs truncate block font-sans">
                                  {mod?.name || instId}
                                </span>
                                <span className="text-[10px] text-zinc-500 font-mono truncate block">
                                  {mod?.description || 'Custom instruction layer'}
                                </span>
                              </div>
                            </div>

                            <button
                              onClick={() => {
                                setSelectedInstructionIds(selectedInstructionIds.filter(id => id !== instId));
                              }}
                              className="p-1 text-zinc-500 hover:text-rose-400 transition cursor-pointer"
                              title="Remove Layer"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Add Layer Selector */}
                  <div className="flex items-center gap-2 pt-1">
                    <select
                      id="add-instruction-select"
                      className="flex-1 bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-zinc-300 text-xs font-mono outline-none focus:border-zinc-700 cursor-pointer"
                      defaultValue=""
                      onChange={(e) => {
                        if (e.target.value && !selectedInstructionIds.includes(e.target.value)) {
                          setSelectedInstructionIds([...selectedInstructionIds, e.target.value]);
                          e.target.value = '';
                        }
                      }}
                    >
                      <option value="" disabled>+ Snap new instruction brick into stack...</option>
                      {instructionModules
                        .filter(m => !selectedInstructionIds.includes(m.id))
                        .map(m => (
                          <option key={m.id} value={m.id}>{m.name}</option>
                        ))}
                    </select>
                  </div>
                </div>

                {/* 3. SKILLS PACK SLOT */}
                <div className="p-3.5 bg-zinc-950/60 border border-zinc-850 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between pb-1.5 border-b border-zinc-900">
                    <div className="flex items-center gap-2">
                      <Brain size={14} className="text-amber-400" />
                      <span className="font-medium text-zinc-200 text-[13px]">
                        Skills <span className="tnum text-[11px] text-zinc-500">({selectedSkillIds.length})</span>
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {availableSkills.map(skill => {
                      const isAttached = selectedSkillIds.includes(skill.id);
                      return (
                        <div
                          key={skill.id}
                          onClick={() => {
                            if (isAttached) {
                              setSelectedSkillIds(selectedSkillIds.filter(id => id !== skill.id));
                            } else {
                              setSelectedSkillIds([...selectedSkillIds, skill.id]);
                            }
                          }}
                          className={`p-2.5 rounded-lg border transition cursor-pointer select-none flex items-start gap-2.5 ${
                            isAttached 
                              ? 'bg-amber-500/10 border-amber-500/30 text-amber-200' 
                              : 'bg-zinc-900/30 border-zinc-800/80 text-zinc-400 hover:border-zinc-700'
                          }`}
                        >
                          <span className="text-base shrink-0 mt-0.5">{skill.icon || '⚡'}</span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between">
                              <span className="font-semibold text-zinc-200 text-xs font-sans truncate">
                                {skill.name}
                              </span>
                              {isAttached && <Check size={12} className="text-amber-400 shrink-0" />}
                            </div>
                            <p className="text-[10px] text-zinc-500 leading-tight mt-0.5 truncate font-sans">
                              {skill.description}
                            </p>
                            {skill.requiredToolIds?.length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-1.5">
                                {skill.requiredToolIds.map((t: string) => (
                                  <span key={t} className="px-1 py-0.2 rounded bg-zinc-950 border border-zinc-800 text-[8.5px] font-mono text-zinc-400">
                                    {t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 4. TOOLS & MCP SERVERS SLOT */}
                <div className="p-3.5 bg-zinc-950/60 border border-zinc-850 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between pb-1.5 border-b border-zinc-900">
                    <div className="flex items-center gap-2">
                      <Hammer size={14} className="text-rose-400" />
                      <span className="font-medium text-zinc-200 text-[13px]">
                        Tools <span className="tnum text-[11px] text-zinc-500">({resolvedTools.length})</span>
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {resolvedTools.map(t => (
                      <div key={t.id || t.name} className="p-2 bg-zinc-900/40 border border-zinc-800 rounded-md flex items-center justify-between gap-1.5">
                        <div className="min-w-0">
                          <span className="font-mono text-zinc-200 text-[11px] truncate block">
                            {t.displayName || t.name}
                          </span>
                          <span className="text-[9px] text-zinc-500 font-mono block">
                            {t.category || t.sourceType || 'native'}
                          </span>
                        </div>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono shrink-0 ${
                          t.sourceType === 'mcp' ? 'bg-indigo-500/15 text-indigo-400 border border-indigo-500/30' : 'bg-zinc-800 text-zinc-400'
                        }`}>
                          {t.sourceType || 'native'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* X-RAY PROMPT INSPECTOR */}
            {activeTab === 'xray' && (
              <div className="space-y-3.5">
                <div className="p-3 bg-zinc-950 border border-zinc-800 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-indigo-400 text-[12px]">
                      Simulated user prompt
                    </span>
                    <button
                      onClick={handleInspectPrompt}
                      disabled={inspecting}
                      className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-[10.5px] font-semibold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw size={11} className={inspecting ? 'animate-spin' : ''} />
                      <span>Re-Compile Context</span>
                    </button>
                  </div>
                  <input
                    type="text"
                    value={testUserInput}
                    onChange={(e) => setTestUserInput(e.target.value)}
                    className="w-full bg-zinc-900 border border-zinc-800 rounded px-3 py-1.5 text-zinc-200 font-sans text-xs outline-none focus:border-zinc-700"
                    placeholder="Enter test user message..."
                  />
                </div>

                {inspecting && (
                  <div className="space-y-2" role="status" aria-label="Compiling context">
                    <div className="h-12 w-full skeleton" />
                    <div className="h-32 w-full skeleton" />
                  </div>
                )}
                {!inspecting && !inspectionResult && (
                  <div className="p-3 bg-zinc-950 border border-dashed border-zinc-800 rounded-[6px] text-[12px] text-zinc-500">
                    Run Re-Compile Context to preview the assembled prompt, token estimate, and tool list.
                  </div>
                )}
                {inspectionResult && !inspecting && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <div className="p-2.5 bg-zinc-950 border border-zinc-800 rounded-lg">
                        <span className="text-[10px] text-zinc-500 font-medium block">Est. tokens</span>
                        <span className="text-base font-bold text-indigo-400 font-mono">{inspectionResult.tokenEstimate}</span>
                      </div>
                      <div className="p-2.5 bg-zinc-950 border border-zinc-800 rounded-lg">
                        {/* Audit §2.10 (minor #12): label matches the model card ("Minimax M3.1"), not the raw provider type; policy in ./xray-labels. */}
                        <span className="text-[10px] text-zinc-500 font-medium block">Model</span>
                        <span className="text-xs font-semibold text-emerald-400 font-mono truncate block">
                          {xrayModelLabel(selectedModelId, modelModules, inspectionResult.modelConfig)}
                        </span>
                      </div>
                      <div className="p-2.5 bg-zinc-950 border border-zinc-800 rounded-lg">
                        <span className="text-[10px] text-zinc-500 font-medium block">Tools</span>
                        <span className="text-base font-bold text-zinc-200 font-mono">{inspectionResult.tools?.length || 0}</span>
                      </div>
                      <div className="p-2.5 bg-zinc-950 border border-zinc-800 rounded-lg">
                        <span className="text-[10px] text-zinc-500 font-medium block">History</span>
                        <span className="text-base font-bold text-zinc-200 font-mono">{inspectionResult.history?.length || 0}</span>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] text-zinc-400 font-medium block">
                        Compiled system prompt
                      </label>
                      <pre className="p-3 bg-zinc-950 border border-zinc-850 rounded-lg text-zinc-300 font-mono text-[10.5px] leading-relaxed max-h-72 overflow-y-auto whitespace-pre-wrap select-text">
                        {inspectionResult.systemPrompt}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Footer — audit §2.5/§2.10 (minor #11): the save button used to
              truncate to "Save & Commit M…" because the hint span had equal
              flex claim on the row; the hint now yields (truncate) and the
              button keeps its full label. */}
          <div className="p-3.5 bg-zinc-950 border-t border-zinc-850 flex items-center justify-between gap-3 shrink-0 select-none">
            <span className="text-[10.5px] text-zinc-500 font-mono min-w-0 truncate">
              Changes take effect on the next turn via WebSocket hot-swap.
            </span>

            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={onClose}
                className="px-3 py-1.5 rounded-md border border-zinc-800 hover:bg-zinc-900 text-zinc-400 font-semibold transition cursor-pointer shrink-0"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveManifest}
                disabled={saving}
                title="Save & Commit Manifest"
                className="px-4 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white font-semibold transition cursor-pointer disabled:opacity-50 flex items-center gap-1.5 shrink-0 whitespace-nowrap"
              >
                {saving ? <RefreshCw size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                <span>Save & Commit Manifest</span>
              </button>
            </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
}
