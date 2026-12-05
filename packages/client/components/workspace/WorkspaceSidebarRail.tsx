import { Folder, FolderOpen, PanelLeftOpen, Plus, Settings2 } from 'lucide-react';
import type { Channel, Workspace } from '@/types/crowd-os';
import ThemeToggle from '@/components/ui/ThemeToggle';
import WorkspaceDropdown from './WorkspaceDropdown';
import { categoryAccentClass, deriveInitials } from './panel-resize-model';

export interface workspaceSidebarRailProps {
  activeWS: Workspace | undefined;
  activeChannelId: string | null;
  onSelectChannel: (channelId: string) => void;
  onToggleCategory: (categoryId: string) => void;
  onCreateChannel: (categoryId: string) => void;
  approvalCountByChannel: Record<string, number>;
  liveByChannel: Record<string, { runtime: string | null }>;
  operatorInitials: string;
  operatorName: string;
  onOpenProfile: () => void;
  onOpenSettings: () => void;
  onToggleRail?: () => void;
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

function channelTooltip(
  ch: Channel,
  approvals: number,
  liveRuntime: string | null | undefined,
  isLive: boolean,
): string {
  const parts = [`#${ch.name}`];
  if (ch.unreadCount > 0) parts.push(`${ch.unreadCount} unread`);
  if (ch.hasMention) parts.push('mention');
  if (approvals > 0) parts.push(`${approvals} approval${approvals === 1 ? '' : 's'}`);
  if (isLive) parts.push(liveRuntime ? `live · ${liveRuntime}` : 'live');
  return parts.join(' · ');
}

export default function WorkspaceSidebarRail({
  activeWS,
  activeChannelId,
  onSelectChannel,
  onToggleCategory,
  onCreateChannel,
  approvalCountByChannel,
  liveByChannel,
  operatorInitials,
  operatorName,
  onOpenProfile,
  onOpenSettings,
  onToggleRail,
}: workspaceSidebarRailProps) {
  const topChannels = activeWS?.channels || [];
  const categories = activeWS?.categories || [];

  const renderChannelTile = (ch: Channel, size: 'top' | 'nested') => {
    const isActive = ch.id === activeChannelId;
    const unreads = ch.unreadCount || 0;
    const approvals = approvalCountByChannel[ch.id] ?? 0;
    const liveInfo = liveByChannel[ch.id];
    const isLive = Boolean(liveInfo);
    const initials = deriveInitials(ch.name);
    const tip = channelTooltip(ch, approvals, liveInfo?.runtime, isLive);

    const sizeClass = size === 'top' ? 'w-11 h-11 text-[12px]' : 'w-10 h-10 text-[11px]';
    const shapeAndTone = isActive
      ? 'rounded-[14px] bg-indigo-500/20 border border-indigo-500/50 text-indigo-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
      : 'rounded-[22px] hover:rounded-[14px] bg-zinc-900 border border-zinc-800/90 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100';

    return (
      <div key={ch.id} className="relative flex items-center justify-center w-full">
        {/* Left-edge active / unread pill */}
        {isActive ? (
          <span
            aria-hidden="true"
            className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-6 rounded-r-full bg-indigo-400 shadow-[0_0_8px_rgba(99,102,241,0.5)]"
          />
        ) : unreads > 0 ? (
          <span
            aria-hidden="true"
            className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-2.5 rounded-r-full bg-zinc-300"
          />
        ) : null}

        <button
          type="button"
          onClick={() => onSelectChannel(ch.id)}
          aria-current={isActive ? 'page' : undefined}
          aria-label={tip}
          title={tip}
          className={`relative ${sizeClass} ${shapeAndTone} font-semibold tracking-tight flex items-center justify-center transition-all duration-150 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 active:scale-95`}
        >
          <span>{initials}</span>

          {/* Unread count pill (bottom-right) */}
          {unreads > 0 && (
            <span className="absolute -bottom-1 -right-1 tnum min-w-[17px] h-[16px] px-1 rounded-full bg-rose-500 border-2 border-[#0c0c0f] text-[9px] font-mono font-bold text-white flex items-center justify-center leading-none">
              {formatBadgeCount(unreads)}
            </span>
          )}

          {/* Approval amber micro-badge (top-right) */}
          {approvals > 0 && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-amber-400 border-2 border-[#0c0c0f]"
            />
          )}

          {/* Live-run indigo dot (top-left) */}
          {isLive && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -left-0.5 w-2.5 h-2.5 rounded-full bg-indigo-400 border-2 border-[#0c0c0f]"
            />
          )}

          {/* Mention rose dot (bottom-left, when no unread pill or alongside) */}
          {ch.hasMention && unreads === 0 && (
            <span
              aria-hidden="true"
              className="absolute -bottom-0.5 -left-0.5 w-2.5 h-2.5 rounded-full bg-rose-500 border-2 border-[#0c0c0f]"
            />
          )}
        </button>
      </div>
    );
  };

  return (
    <div className="w-full h-full flex flex-col items-center bg-[#0c0c0f] select-none overflow-hidden">
      {/* Compact Workspace Switcher */}
      <div className="w-full flex flex-col items-center pt-1.5 shrink-0">
        <WorkspaceDropdown compact />
        <div className="w-8 h-px bg-zinc-800/80 my-1.5 shrink-0" aria-hidden="true" />
      </div>

      {/* Scrollable Channel & Category Folder Rail */}
      <div className="flex-1 w-full overflow-y-auto overflow-x-hidden scrollbar-none py-2 flex flex-col items-center gap-2">
        {!activeWS ? (
          <div className="space-y-2 animate-pulse flex flex-col items-center">
            {[1, 2, 3, 4].map(i => (
              <div key={i} className="w-11 h-11 rounded-[22px] skeleton" />
            ))}
          </div>
        ) : (
          <>
            {topChannels.map(ch => renderChannelTile(ch, 'top'))}

            {topChannels.length > 0 && categories.length > 0 && (
              <div className="w-8 h-px bg-zinc-800/80 my-0.5 shrink-0" aria-hidden="true" />
            )}

            {categories.map(category => {
              const children = category.channels || [];
              const hasActiveChild = children.some(c => c.id === activeChannelId);
              const totalUnreads = children.reduce((sum, c) => sum + (c.unreadCount || 0), 0);
              const totalApprovals = children.reduce((sum, c) => sum + (approvalCountByChannel[c.id] ?? 0), 0);
              const accentClass = categoryAccentClass(category.id);

              if (category.collapsed) {
                const preview = children.slice(0, 4);
                const collapsedTip = `${category.name} (${children.length} channel${children.length === 1 ? '' : 's'})`;
                return (
                  <div key={category.id} id={`category-${category.id}`} className="relative flex items-center justify-center w-full">
                    {hasActiveChild && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-6 rounded-r-full bg-indigo-400 shadow-[0_0_8px_rgba(99,102,241,0.5)]"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => onToggleCategory(category.id)}
                      aria-expanded={false}
                      aria-label={`Expand category ${category.name}`}
                      title={collapsedTip}
                      className={`relative w-12 h-12 rounded-2xl bg-zinc-900/90 border transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 active:scale-95 ${
                        hasActiveChild ? 'border-indigo-500/50' : 'border-zinc-800/90 hover:border-zinc-700 hover:bg-zinc-800/80'
                      } ${preview.length === 0 ? 'flex items-center justify-center' : 'grid grid-cols-2 grid-rows-2 gap-1 p-1.5'}`}
                    >
                      {preview.length === 0 ? (
                        <Folder size={16} className="text-zinc-400" aria-hidden="true" />
                      ) : (
                        preview.map(ch => (
                          <span
                            key={ch.id}
                            className={`w-4 h-4 rounded-[5px] text-[8px] font-bold flex items-center justify-center leading-none ${
                              ch.id === activeChannelId
                                ? 'bg-indigo-500/30 text-indigo-200 border border-indigo-400/40'
                                : 'bg-zinc-800/90 text-zinc-300'
                            }`}
                          >
                            {deriveInitials(ch.name)}
                          </span>
                        ))
                      )}

                      {totalUnreads > 0 && (
                        <span className="absolute -bottom-1 -right-1 tnum min-w-[17px] h-[16px] px-1 rounded-full bg-rose-500 border-2 border-[#0c0c0f] text-[9px] font-mono font-bold text-white flex items-center justify-center leading-none">
                          {formatBadgeCount(totalUnreads)}
                        </span>
                      )}

                      {totalApprovals > 0 && (
                        <span
                          aria-hidden="true"
                          className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-amber-400 border-2 border-[#0c0c0f]"
                        />
                      )}
                    </button>
                  </div>
                );
              }

              return (
                <div
                  key={category.id}
                  id={`category-${category.id}`}
                  className="w-[54px] rounded-2xl bg-zinc-900/75 border border-zinc-800/75 py-1.5 flex flex-col items-center gap-1.5 shrink-0"
                >
                  <button
                    type="button"
                    onClick={() => onToggleCategory(category.id)}
                    aria-expanded={true}
                    aria-label={`Collapse category ${category.name}`}
                    title={`Collapse ${category.name}`}
                    className={`w-10 h-10 rounded-xl border flex flex-col items-center justify-center gap-0.5 transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 active:scale-95 ${accentClass}`}
                  >
                    <FolderOpen size={13} aria-hidden="true" />
                    <span className="text-[8px] font-mono font-bold leading-none">
                      {deriveInitials(category.name)}
                    </span>
                  </button>

                  {children.map(ch => renderChannelTile(ch, 'nested'))}

                  <button
                    type="button"
                    onClick={() => onCreateChannel(category.id)}
                    aria-label={`Create channel in ${category.name}`}
                    title={`Create channel in ${category.name}`}
                    className="w-8 h-6 rounded-lg bg-zinc-900/60 hover:bg-zinc-800 border border-zinc-800/70 text-zinc-500 hover:text-zinc-200 flex items-center justify-center transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 active:scale-95"
                  >
                    <Plus size={12} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </>
        )}
      </div>

      {/* Footer — keeps #sidebar-user-section intact */}
      <div
        id="sidebar-user-section"
        className="w-full bg-[#09090b] border-t border-zinc-900 py-2 flex flex-col items-center gap-1.5 shrink-0"
      >
        <button
          type="button"
          onClick={onOpenProfile}
          aria-label="Open user profile"
          title={`Open user profile (${operatorName})`}
          className="relative w-9 h-9 rounded-xl bg-amber-500/12 border border-amber-500/20 text-amber-400 flex items-center justify-center text-[11px] font-bold hover:bg-amber-500/20 transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30"
        >
          {operatorInitials}
          <span
            className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-zinc-500 border-2 border-[#09090b]"
            title="Local profile - presence unknown (no live source)"
          />
        </button>

        <div className="flex flex-col items-center gap-1 [&>button]:w-7 [&>button]:h-7">
          <ThemeToggle />
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label="Open settings"
            title="Open settings console"
            className="w-7 h-7 rounded-lg bg-zinc-900/60 hover:bg-zinc-900 border border-zinc-800/60 hover:border-zinc-700 text-zinc-400 hover:text-zinc-100 transition flex items-center justify-center cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30 active:scale-95"
          >
            <Settings2 size={14} aria-hidden="true" />
          </button>
          {onToggleRail && (
            <button
              type="button"
              onClick={onToggleRail}
              aria-label="Expand sidebar"
              title="Expand sidebar"
              className="w-7 h-7 rounded-lg bg-zinc-900/60 hover:bg-zinc-900 border border-zinc-800/60 hover:border-zinc-700 text-zinc-400 hover:text-zinc-100 transition flex items-center justify-center cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30 active:scale-95"
            >
              <PanelLeftOpen size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
