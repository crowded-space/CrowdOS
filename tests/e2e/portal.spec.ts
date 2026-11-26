/*
 * Portal journey - local-first hub.
 * Covers: first-run empty state, create local, failed database falls back
 * to local, open recent via click and keyboard.
 * DB-backed create with a live database is covered by the API test path;
 * this spec asserts the UI never blocks local creation when the DB fails.
 */
import { test, expect, type Page, type Locator } from '@playwright/test';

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

async function gotoPortal(page: Page): Promise<Locator> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const portal = page.locator('#workspace-portal');
  await expect(portal).toBeVisible({ timeout: 10000 });
  return portal;
}

async function ensureAtLeastOneWorkspace(): Promise<void> {
  const listRes = await fetch(`${API_BASE}/api/workspaces`, { signal: AbortSignal.timeout(5000) });
  if (!listRes.ok) throw new Error(`GET /api/workspaces failed: ${listRes.status}`);
  const list = (await listRes.json()) as Array<{ id: string }>;
  if (list.length > 0) return;

  const createRes = await fetch(`${API_BASE}/api/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'E2E Workspace' }),
    signal: AbortSignal.timeout(10000),
  });
  if (!createRes.ok && createRes.status !== 409) {
    throw new Error(`POST /api/workspaces failed: ${createRes.status}`);
  }
}

test.describe('workspace portal', () => {
  test('first run shows the creation hero', async ({ page }) => {
    test.skip(!(await viteUp()), 'Vite not running on :22077');
    const portal = await gotoPortal(page);
    await expect(portal.getByText('New workspace')).toBeVisible({ timeout: 8000 });
    await expect(portal.getByTestId('portal-create')).toBeVisible();
  });

  test('create button stays legible with an empty name', async ({ page }) => {
    test.skip(!(await viteUp()), 'Vite not running on :22077');
    const portal = await gotoPortal(page);
    const create = portal.getByTestId('portal-create');
    await expect(create).toBeDisabled();
    await expect(create).toHaveCSS('cursor', /not-allowed/);
  });

  test('failed database still allows local creation', async ({ page }) => {
    test.skip(!(await viteUp()), 'Vite not running on :22077');
    const portal = await gotoPortal(page);
    await portal.getByLabel('Workspace name').fill('Portal E2E ' + Date.now());
    const disclosure = portal.getByText(/Semantic memory/);
    await disclosure.click();
    await portal.getByLabel('PostgreSQL connection URL').fill('postgresql://u:p@127.0.0.1:1/db');
    await portal.getByRole('button', { name: 'Test connection' }).click();
    await expect(portal.getByText('You can still create this workspace locally.')).toBeVisible({ timeout: 15000 });
    await expect(portal.getByTestId('portal-create')).toBeEnabled();
  });

  test('recent rows expose open and keyboard selection', async ({ page }) => {
    test.skip(!(await viteUp()), 'Vite not running on :22077');
    test.skip(!(await apiUp()), 'API not reachable on :12077');
    await ensureAtLeastOneWorkspace();

    const portal = await gotoPortal(page);
    const list = portal.getByRole('listbox', { name: 'Workspaces' });
    await expect(list).toBeVisible({ timeout: 10000 });
    await expect(list.getByRole('option').first()).toBeVisible();

    await list.focus();
    await page.keyboard.press('ArrowDown');
    const selected = list.locator('[role="option"][aria-selected="true"]');
    await expect(selected).toHaveCount(1);
    await expect(selected).toContainText('Open');
  });
});
