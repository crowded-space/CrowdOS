import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import type { Workspace } from '@/types/crowd-os';

const seed = vi.hoisted(() => ({
  workspaces: [
    {
      id: 'ws-1',
      name: 'Alpha Studio',
      icon: 'crow',
      channels: [
        { id: 'ch-top-1', name: 'general', unreadCount: 5, hasMention: false },
        { id: 'ch-top-2', name: 'build-ops', unreadCount: 120, hasMention: true },
      ],
      categories: [
        {
          id: 'cat-collapsed',
          name: 'Core Engineering',
          collapsed: true,
          channels: [
            { id: 'ch-c1', name: 'backend-api', unreadCount: 3, hasMention: false },
            { id: 'ch-c2', name: 'frontend-ui', unreadCount: 4, hasMention: false },
            { id: 'ch-c3', name: 'qa-suite', unreadCount: 0, hasMention: false },
          ],
        },
        {
          id: 'cat-expanded',
          name: 'Research Lab',
          collapsed: false,
          channels: [
            { id: 'ch-e1', name: 'agent-evals', unreadCount: 2, hasMention: false },
            { id: 'ch-e2', name: 'prompt-design', unreadCount: 0, hasMention: true },
          ],
        },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
    } as Workspace,
  ],
  activeWorkspaceId: 'ws-1',
  setSettingsModalOpen: vi.fn(),
  setWorkspaceSettingsTab: vi.fn(),
  leaveWorkspace: vi.fn(),
}));

vi.mock('@/stores/crowd-os-store', () => ({
  useCrowdOSStore: (selector: (s: typeof seed) => unknown) => selector(seed),
}));

vi.mock('@/components/ui/ToastProvider', () => ({
  useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn() }),
}));

vi.mock('@/components/ui/ThemeToggle', () => ({
  default: () => <button type="button" aria-label="Toggle theme" />,
}));

vi.mock('@/components/ui/ConfirmDialog', () => ({
  default: () => null,
}));

import WorkspaceSidebarRail from './WorkspaceSidebarRail';

function renderRail(activeChannelId = 'ch-top-1'): string {
  return renderToString(
    <WorkspaceSidebarRail
      activeWS={seed.workspaces[0]}
      activeChannelId={activeChannelId}
      onSelectChannel={vi.fn()}
      onToggleCategory={vi.fn()}
      onCreateChannel={vi.fn()}
      approvalCountByChannel={{ 'ch-c1': 1 }}
      liveByChannel={{ 'ch-e1': { runtime: 'agentic' } }}
      operatorInitials="LO"
      operatorName="Local Operator"
      onOpenProfile={vi.fn()}
      onOpenSettings={vi.fn()}
      onToggleRail={vi.fn()}
    />,
  ).replace(/<!-- -->/g, '');
}

describe('WorkspaceSidebarRail', () => {
  it('renders top-level channels with initials, unread pill (capped at 99+), and active indicator', () => {
    const html = renderRail('ch-top-1');
    expect(html).toContain('>GE<');
    expect(html).toContain('>BO<');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('>5<');
    expect(html).toContain('>99+<');
  });

  it('renders collapsed category as aria-expanded="false" folder button with 2x2 preview chips and aggregated unread count', () => {
    const html = renderRail('ch-top-1');
    expect(html).toContain('id="category-cat-collapsed"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Expand category Core Engineering"');
    expect(html).toContain('grid-cols-2 grid-rows-2');
    expect(html).toContain('>BA<');
    expect(html).toContain('>FU<');
    expect(html).toContain('>QS<');
    // 3 + 4 = 7 aggregated unreads
    expect(html).toContain('>7<');
  });

  it('renders expanded category as vertical pill with aria-expanded="true" header button and stacked child channel tiles', () => {
    const html = renderRail('ch-e1');
    expect(html).toContain('id="category-cat-expanded"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Collapse category Research Lab"');
    expect(html).toContain('>RL<');
    expect(html).toContain('>AE<');
    expect(html).toContain('>PD<');
    expect(html).toContain('aria-label="Create channel in Research Lab"');
  });

  it('preserves required E2E selectors (#sidebar-user-section and Open workspace menu) in rail mode', () => {
    const html = renderRail('ch-top-1');
    expect(html).toContain('id="sidebar-user-section"');
    expect(html).toContain('aria-label="Open workspace menu"');
    expect(html).toContain('aria-label="Expand sidebar"');
  });
});
