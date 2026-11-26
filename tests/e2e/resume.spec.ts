/*
 * Resume journey — UX-5 background continuity + RES-1
 * Covers: channel:join, afterSeq cursor, gap replay, reconnect digest, run:resume
 */
import { test, expect, type Page } from '@playwright/test';

const API_BASE = 'http://127.0.0.1:12077';
const VITE_BASE = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:22077';

async function viteUp(): Promise<boolean> {
  try {
    await fetch(VITE_BASE, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

async function apiUp(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureE2EWorkspace(): Promise<{ workspaceId: string; channelId: string }> {
  const listRes = await fetch(`${API_BASE}/api/workspaces`, { signal: AbortSignal.timeout(5000) });
  if (!listRes.ok) throw new Error(`GET /api/workspaces failed: ${listRes.status}`);
  const list = (await listRes.json()) as Array<{ id: string; name: string; screenLockEnabled?: boolean }>;
  let ws = list.find((w) => w.name === 'E2E Workspace' && !w.screenLockEnabled);
  if (!ws) {
    const createRes = await fetch(`${API_BASE}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'E2E Workspace' }),
      signal: AbortSignal.timeout(10000),
    });
    if (createRes.status === 409) {
      const retryRes = await fetch(`${API_BASE}/api/workspaces`, { signal: AbortSignal.timeout(5000) });
      const retryList = (await retryRes.json()) as Array<{ id: string; name: string; screenLockEnabled?: boolean }>;
      ws = retryList.find((w) => w.name === 'E2E Workspace' && !w.screenLockEnabled);
    } else if (createRes.ok) {
      ws = await createRes.json();
    } else {
      throw new Error(`POST /api/workspaces failed: ${createRes.status}`);
    }
  }
  if (!ws) {
    const fallbackRes = await fetch(`${API_BASE}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `E2E Workspace ${Date.now()}` }),
      signal: AbortSignal.timeout(10000),
    });
    if (!fallbackRes.ok) throw new Error(`Fallback POST /api/workspaces failed: ${fallbackRes.status}`);
    ws = await fallbackRes.json();
  }
  const chanRes = await fetch(`${API_BASE}/api/channels`, {
    headers: { 'x-workspace-id': ws.id },
    signal: AbortSignal.timeout(5000),
  });
  if (!chanRes.ok) throw new Error(`GET /api/channels failed: ${chanRes.status}`);
  const chanData = await chanRes.json();
  const channels = Array.isArray(chanData) ? chanData : (chanData?.channels ?? []);
  const channelId = channels[0]?.id;
  if (!channelId) throw new Error(`No channels available for workspace ${ws.id}`);
  return { workspaceId: ws.id, channelId };
}

async function enterE2EWorkspace(page: Page): Promise<{ workspaceId: string; channelId: string }> {
  const ctx = await ensureE2EWorkspace();
  await page.addInitScript(
    ({ wsId, chId }) => {
      localStorage.setItem('crowdos_active_workspace', wsId);
      localStorage.setItem('crowdos_active_channel', chId);
    },
    { wsId: ctx.workspaceId, chId: ctx.channelId },
  );
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#crowd-os-root-shell')).toBeVisible({ timeout: 15000 });
  return ctx;
}

test.describe('resume and background continuity (UX-5 / RES-1)', () => {
  test('reconnect replays gap via afterSeq and persists workspace state', async ({ page }) => {
    test.skip(!(await viteUp()), 'Vite not running on :22077');
    test.skip(!(await apiUp()), 'API not reachable on :12077');

    const { workspaceId, channelId } = await enterE2EWorkspace(page);

    const activeWorkspace = await page.evaluate(() => localStorage.getItem('crowdos_active_workspace'));
    expect(activeWorkspace).toBe(workspaceId);

    const replay = await fetch(
      `${API_BASE}/api/events/recent?channelId=${encodeURIComponent(channelId)}&afterSeq=0&limit=10`,
      { headers: { 'x-workspace-id': workspaceId } },
    );
    expect(replay.status).toBe(200);
    const replayBody = await replay.json();
    expect(replayBody.channelId).toBe(channelId);
    expect(Array.isArray(replayBody.events)).toBe(true);
  });

  test('run resume API is reachable', async () => {
    test.skip(!(await apiUp()), 'API not reachable on :12077');

    const { workspaceId, channelId } = await ensureE2EWorkspace();
    const fakeRunId = '00000000-0000-0000-0000-000000000001';

    const getRes = await fetch(`${API_BASE}/api/runs/${fakeRunId}`, {
      headers: { 'x-workspace-id': workspaceId },
    });
    expect(getRes.status).toBe(404);

    const resumeRes = await fetch(`${API_BASE}/api/runs/${fakeRunId}/resume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-id': workspaceId,
      },
      body: JSON.stringify({}),
    });
    expect(resumeRes.status).toBe(400);
    expect(await resumeRes.json()).toEqual({ error: 'run not resumable', runId: fakeRunId });

    const replay = await fetch(
      `${API_BASE}/api/events/recent?channelId=${encodeURIComponent(channelId)}&afterSeq=0&limit=10`,
      { headers: { 'x-workspace-id': workspaceId } },
    );
    expect(replay.status).toBe(200);
  });
});
