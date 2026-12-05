import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const seed = vi.hoisted(() => ({
  workspaces: [
    {
      id: 'ws-1',
      name: 'WS',
      icon: '💼',
      categories: [],
      channels: [{ id: 'ch-1', name: 'general' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  activeWorkspaceId: 'ws-1',
  activeChannelId: 'ch-1',
  messages: [],
  agents: [],
  addMessage: vi.fn(),
  clearChannelMessages: vi.fn(),
  messageLocateTarget: null,
  clearMessageLocate: vi.fn(),
  rightPanelView: 'none',
  setRightPanelView: vi.fn(),
  selectedSandboxFile: 'src/index.ts',
  setSelectedSandboxFile: vi.fn(),
  openAgentProfileModal: vi.fn(),
  selectedMode: 'auto',
  isPinned: false,
  pinnedModeByChannel: {},
  setMode: vi.fn(),
  togglePin: vi.fn(),
  reconnectDigest: null,
  clearReconnectDigest: vi.fn(),
  cancelRun: vi.fn(),
  cancellingByAgent: {},
  approvalRequests: [],
  artifactsByRun: {},
  jobsByRun: {},
  draftByChannel: {},
  draftExpandNonce: 0,
  setDraft: vi.fn(),
  clearDraft: vi.fn(),
  outbox: [],
  queueSend: vi.fn(),
  appliesTo: null,
  setAppliesTo: vi.fn(),
  channelCursors: {},
}));

vi.mock('@/stores/crowd-os-store', () => {
  const useCrowdOSStore = (selector?: (s: typeof seed) => unknown) =>
    selector ? selector(seed) : seed;
  (useCrowdOSStore as unknown as { getState: () => typeof seed }).getState = () => seed;
  return { useCrowdOSStore };
});

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({
    toast: vi.fn(),
    showSuccess: vi.fn(),
    showError: vi.fn(),
    showInfo: vi.fn(),
  }),
}));

vi.mock('@/src/config/socket', () => ({
  socket: {
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
    connected: false,
  },
}));

vi.mock('@/components/ui/ConfirmDialog', () => ({
  default: () => null,
}));

import MainChatArea from './MainChatArea';

describe('SandboxEditorPanel in MainChatArea', () => {
  it('renders the top resize slider, chevron collapse, maximize, and close buttons when a file is selected', () => {
    const html = renderToString(<MainChatArea />);
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-label="Resize code editor height"');
    expect(html).toContain('aria-label="Collapse code editor"');
    expect(html).toContain('aria-label="Maximize code editor"');
    expect(html).toContain('aria-label="Close code editor"');
    const sliderMatch = html.match(/<div[^>]*aria-label="Resize code editor height"[^>]*>/);
    expect(sliderMatch).not.toBeNull();
    expect(sliderMatch?.[0]).toContain('absolute');
    expect(sliderMatch?.[0]).not.toMatch(/\brelative\b/);
  });

  it('renders SandboxCodeViewer inside a flex-column container with min-h-0', () => {
    const html = renderToString(<MainChatArea />);
    expect(html).toContain('flex min-h-0 flex-col overflow-hidden');
    expect(html).toContain('flex-1 min-h-0 overflow-hidden py-3 relative');
    expect(html).toContain('contain:layout style');
  });
});
