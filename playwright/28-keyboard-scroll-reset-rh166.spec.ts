/**
 * PW-28 — RH-166: iOS keyboard leaves the window scrolled, so the submit
 * button / header end up off-screen (feat/RH-166-keyboard-scroll-reset)
 *
 * Since RH-58 the app uses a locked viewport (body h-dvh overflow-hidden;
 * <main> is the only scroller). On iOS, focusing a field scrolls the WINDOW
 * up by ~keyboard height and closing the keyboard does not scroll it back,
 * so the header is pushed off the top and the frame is left shifted.
 * `KeyboardScrollReset` (mounted in app/layout.tsx) calls
 * window.scrollTo(0, 0) when focus leaves every editable element (focusout,
 * ~100ms debounce) or when visualViewport grows back — and never touches
 * <main>.scrollTop.
 *
 * SIMULATION CAVEAT: with body overflow-hidden and a document exactly as tall
 * as the viewport, neither Playwright Chromium nor WebKit (iPhone 15 device)
 * can produce a real window scroll offset — window.scrollTo(0, 370) and
 * document.scrollingElement.scrollTop = 370 both leave scrollY at 0 (verified
 * by `forceWindowOffset` below, which asserts it). So the iOS state is
 * emulated: `window.scrollY` is stubbed to a settable offset, and
 * `window.scrollTo` is replaced by a spy that updates that offset AND
 * translates <body> by -offset (what the shifted window looks like on iOS:
 * header off the top). The app's own reset code therefore runs for real
 * (focusout -> timer -> scrollTo(0,0)); only the browser's reaction to
 * scrollTo is emulated. Against a build without the fix nothing resets the
 * offset, so these tests fail.
 *
 * Test cases:
 *   TC-01: order detail, "Sửa xong" + note typed, keyboard closes -> window
 *          offset reset to 0, PageHeader on-screen, "Lưu thay đổi" inside the
 *          viewport (geometry checked BEFORE any click / scrollIntoView).
 *   TC-02: focus moving textarea -> another field does NOT reset (no jump).
 *   TC-03: inner <main> scroll position is preserved by the reset.
 *   TC-04: new-order form — after the same sequence the submit button
 *          ("Tạo đơn hàng") is inside the viewport and the header is on-screen.
 *   TC-05: change-password form — after the same sequence the submit button
 *          ("Lưu thay đổi", never submitted) and header are inside the viewport.
 *   TC-06: viewport-only keyboard close (field KEEPS focus): visualViewport
 *          shrinks then returns to full height -> offset reset to 0, focus
 *          still in the textarea, <main>.scrollTop preserved, geometry in view.
 *   TC-07: negative — viewport grows only partially (innerHeight - 50) while a
 *          field is focused -> no reset.
 *
 * Runs on chromium and webkit-iphone15 (see playwright.config.ts).
 *
 * Prerequisites: backend at http://localhost:6061, frontend at http://localhost:6060
 */

import { test, expect } from './helpers/fixtures';
import type { Page, Locator } from '@playwright/test';
import { loginViaUI, ADMIN_USER, ADMIN_PASSWORD } from './helpers/auth';
import { uniqueNow } from './helpers/ids';

const API_BASE = process.env.API_URL ?? 'http://localhost:6061/api';
const OFFSET = 370; // ~ iOS keyboard height from the bug report

async function apiLogin(request: import('@playwright/test').APIRequestContext): Promise<string> {
  const res = await request.post(`${API_BASE}/auth/login`, {
    data: { username: ADMIN_USER, password: ADMIN_PASSWORD },
  });
  return (await res.json()).data.token as string;
}

async function seedOrder(
  token: string,
  request: import('@playwright/test').APIRequestContext,
): Promise<{ orderId: string; customerId: string }> {
  const runId = uniqueNow();
  const cRes = await request.post(`${API_BASE}/customers`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { phone: `096${runId.slice(-7)}`, name: `Khách PW-28 ${runId}`, type: 'RETAIL' },
  });
  const customerId = (await cRes.json()).data.id as string;
  const branchId = (await (await request.get(`${API_BASE}/branches`, { headers: { Authorization: `Bearer ${token}` } })).json()).data[0].id;
  const oRes = await request.post(`${API_BASE}/orders`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      customer_id: customerId,
      branch_id: branchId,
      product_type: 'SPEAKER',
      device_name: `Loa PW-28-${runId}`,
      fault_description: 'E2E keyboard-scroll-reset test',
      quotation: 0,
    },
  });
  const orderId = (await oRes.json()).data.id as string;
  return { orderId, customerId };
}

async function cleanup(
  token: string,
  request: import('@playwright/test').APIRequestContext,
  customerId: string,
): Promise<void> {
  await request.delete(`${API_BASE}/customers/${customerId}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
}

/**
 * Put the page into the post-iOS-keyboard state: window offset = OFFSET.
 * First tries a REAL offset; if the browser can't produce one (the expected
 * case — see header), installs the scrollY/scrollTo emulation.
 * Returns whether the offset is emulated.
 */
async function forceWindowOffset(page: Page): Promise<boolean> {
  return page.evaluate((offset) => {
    window.scrollTo(0, offset);
    (document.scrollingElement as HTMLElement).scrollTop = offset;
    if (window.scrollY === offset) return false; // real offset took

    const w = window as unknown as { __off: number; __scrollToCalls: Array<[number, number]> };
    w.__off = offset;
    w.__scrollToCalls = [];
    const apply = () => { document.body.style.transform = `translateY(${-w.__off}px)`; };
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => w.__off });
    Object.defineProperty(window, 'pageYOffset', { configurable: true, get: () => w.__off });
    window.scrollTo = ((x: number | ScrollToOptions, y?: number) => {
      const top = typeof x === 'object' ? (x.top ?? 0) : (y ?? 0);
      w.__scrollToCalls.push([0, top]);
      w.__off = top;
      apply();
    }) as typeof window.scrollTo;
    apply();
    return true;
  }, OFFSET);
}

const windowOffset = (page: Page) => page.evaluate(() => window.scrollY);
const scrollToCalls = (page: Page) =>
  page.evaluate(() => ((window as unknown as { __scrollToCalls?: unknown[] }).__scrollToCalls ?? []).length);

/** Simulate the keyboard closing: the focused field loses focus. */
async function closeKeyboard(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300); // > 100ms debounce in KeyboardScrollReset
}

/**
 * Override the live window.visualViewport.height (the component holds the same
 * object) and dispatch a resize event, as iOS does when the keyboard opens/closes.
 */
async function setViewportHeight(page: Page, height: number | 'full', delta = 0): Promise<void> {
  await page.evaluate(([h, d]) => {
    const vv = window.visualViewport!;
    const value = h === 'full' ? window.innerHeight + (d as number) : (h as number);
    Object.defineProperty(vv, 'height', { configurable: true, get: () => value });
    vv.dispatchEvent(new Event('resize'));
  }, [height, delta] as [number | 'full', number]);
}

/** Geometry-only check (no actionability auto-scroll): fully inside the window. */
async function expectInViewport(page: Page, locator: Locator, what: string): Promise<void> {
  const box = await locator.boundingBox();
  const vh = await page.evaluate(() => window.innerHeight);
  expect(box, `${what} has a bounding box`).not.toBeNull();
  expect(box!.y, `${what} top is not above the viewport`).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height, `${what} bottom is within window.innerHeight`).toBeLessThanOrEqual(vh);
}

test.describe('PW-28 RH-166 — window scroll reset after the iOS keyboard closes', () => {
  let token: string;

  test.beforeAll(async ({ request }) => {
    token = await apiLogin(request);
  });

  test('TC-01: order detail — after keyboard close, offset is 0, header on-screen, Save button in viewport', async ({ page, request }) => {
    const { orderId, customerId } = await seedOrder(token, request);
    await loginViaUI(page);
    await page.goto(`/orders/${orderId}`);

    await page.locator('select').selectOption({ label: 'Sửa xong' });
    const notes = page.getByPlaceholder('Thêm ghi chú...');
    await notes.fill('Đã sửa xong máy');
    await notes.focus();
    // The user scrolled <main> down to the Save button before typing the
    // note (on a phone it sits below the fold); the reset must keep it there.
    await page.evaluate(() => {
      const main = document.querySelector('main') as HTMLElement;
      main.scrollTop = main.scrollHeight;
    });

    const emulated = await forceWindowOffset(page);
    test.info().annotations.push({ type: 'offset', description: emulated ? 'emulated (browser cannot scroll a locked window)' : 'real' });
    expect(await windowOffset(page)).toBe(OFFSET);

    // Keyboard closes.
    await closeKeyboard(page);

    expect(await windowOffset(page)).toBe(0);

    // Geometry BEFORE any click / scrollIntoView (Playwright auto-scrolls on
    // actions, so toBeVisible() alone would hide the bug).
    const header = page.getByRole('heading', { level: 1 }).first();
    await expectInViewport(page, header, 'PageHeader title');
    await expect(header).toBeVisible();

    const save = page.getByRole('button', { name: /Lưu thay đổi/i });
    await expectInViewport(page, save, '"Lưu thay đổi" button');
    // Sửa xong + note but no media -> Save is shown but disabled.
    await expect(save).toBeDisabled();

    await cleanup(token, request, customerId);
  });

  test('TC-02: focus moving from the note to another field does not reset the window (no jump)', async ({ page, request }) => {
    const { orderId, customerId } = await seedOrder(token, request);
    await loginViaUI(page);
    await page.goto(`/orders/${orderId}`);

    await page.locator('select').selectOption({ label: 'Sửa xong' });
    const notes = page.getByPlaceholder('Thêm ghi chú...');
    await notes.fill('Đã sửa xong máy');
    await notes.focus();
    await forceWindowOffset(page);

    // Focus goes straight to another editable field (the status <select>).
    await page.locator('select').focus();
    await page.waitForTimeout(300);

    expect(await windowOffset(page)).toBe(OFFSET);
    expect(await scrollToCalls(page)).toBe(0);

    // ...and once that field blurs too, the reset happens.
    await closeKeyboard(page);
    expect(await windowOffset(page)).toBe(0);

    await cleanup(token, request, customerId);
  });

  test('TC-03: inner <main> scroll position is preserved by the reset', async ({ page, request }) => {
    const { orderId, customerId } = await seedOrder(token, request);
    await loginViaUI(page);
    await page.goto(`/orders/${orderId}`);

    await page.locator('select').selectOption({ label: 'Sửa xong' });
    const notes = page.getByPlaceholder('Thêm ghi chú...');
    await notes.fill('Đã sửa xong máy');
    await notes.focus();

    const innerBefore = await page.evaluate(() => {
      const main = document.querySelector('main') as HTMLElement;
      main.scrollTop = 60;
      return { top: main.scrollTop, scrollable: main.scrollHeight > main.clientHeight };
    });
    test.skip(!innerBefore.scrollable || innerBefore.top === 0, '<main> is not scrollable at this viewport size');

    await forceWindowOffset(page);
    await closeKeyboard(page);

    expect(await windowOffset(page)).toBe(0);
    expect(await page.evaluate(() => (document.querySelector('main') as HTMLElement).scrollTop)).toBe(innerBefore.top);

    await cleanup(token, request, customerId);
  });

  test('TC-04: new-order form — submit button and header are on-screen after the keyboard closes', async ({ page }) => {
    await loginViaUI(page);
    await page.goto('/orders/new');

    // Type into a field, then scroll <main> to its end so the submit button
    // is where a user would have it when the keyboard was open.
    const fault = page.locator('textarea').first();
    await fault.fill('Loa rè, mất tiếng');
    await fault.focus();
    await page.evaluate(() => {
      const main = document.querySelector('main') as HTMLElement;
      main.scrollTop = main.scrollHeight;
    });

    await forceWindowOffset(page);
    expect(await windowOffset(page)).toBe(OFFSET);
    await closeKeyboard(page);
    expect(await windowOffset(page)).toBe(0);

    const submit = page.getByRole('button', { name: 'Tạo đơn hàng' });
    await expectInViewport(page, submit, '"Tạo đơn hàng" button');

    // Header lives at the top of <main>'s content; scroll main back to the
    // top (inner scroll only) and check it is on-screen in the window.
    await page.evaluate(() => { (document.querySelector('main') as HTMLElement).scrollTop = 0; });
    await expectInViewport(page, page.getByRole('heading', { name: 'Tạo đơn mới' }), 'PageHeader title');
  });

  test('TC-05: change-password form — submit button and header are on-screen after the keyboard closes', async ({ page }) => {
    await loginViaUI(page);
    await page.goto('/settings/change-password');

    // Fill the password field but never submit (no real password change).
    const pw = page.getByPlaceholder('Nhập mật khẩu mới');
    await pw.fill('Tam-thoi-12345');
    await pw.focus();

    await forceWindowOffset(page);
    expect(await windowOffset(page)).toBe(OFFSET);
    await closeKeyboard(page);
    expect(await windowOffset(page)).toBe(0);

    // Geometry before any click / scroll.
    await expectInViewport(page, page.getByRole('heading', { name: 'Đổi mật khẩu' }), 'PageHeader title');
    await expectInViewport(page, page.getByRole('button', { name: 'Lưu thay đổi' }), '"Lưu thay đổi" button');
  });

  test('TC-06: viewport-only keyboard close (field keeps focus) resets the window and keeps inner scroll', async ({ page, request }) => {
    const { orderId, customerId } = await seedOrder(token, request);
    await loginViaUI(page);
    await page.goto(`/orders/${orderId}`);

    await page.locator('select').selectOption({ label: 'Sửa xong' });
    const notes = page.getByPlaceholder('Thêm ghi chú...');
    await notes.fill('Đã sửa xong máy');
    await notes.focus();
    const innerTop = await page.evaluate(() => {
      const main = document.querySelector('main') as HTMLElement;
      main.scrollTop = main.scrollHeight;
      return main.scrollTop;
    });
    expect(innerTop).toBeGreaterThan(0);

    await forceWindowOffset(page);
    // Keyboard opens: viewport shrinks (~keyboard height).
    await setViewportHeight(page, await page.evaluate(() => window.innerHeight - 300));
    await page.waitForTimeout(300);
    expect(await windowOffset(page)).toBe(OFFSET);

    // Keyboard closes WITHOUT the field blurring: viewport back to full height.
    await setViewportHeight(page, 'full');
    await page.waitForTimeout(300);

    expect(await windowOffset(page)).toBe(0);
    await expect(notes).toBeFocused();
    expect(await page.evaluate(() => (document.querySelector('main') as HTMLElement).scrollTop)).toBe(innerTop);

    await expectInViewport(page, page.getByRole('heading', { level: 1 }).first(), 'PageHeader title');
    await expectInViewport(page, page.getByRole('button', { name: /Lưu thay đổi/i }), '"Lưu thay đổi" button');

    await cleanup(token, request, customerId);
  });

  test('TC-07: partial viewport growth while a field is focused does not reset the window', async ({ page, request }) => {
    const { orderId, customerId } = await seedOrder(token, request);
    await loginViaUI(page);
    await page.goto(`/orders/${orderId}`);

    await page.locator('select').selectOption({ label: 'Sửa xong' });
    const notes = page.getByPlaceholder('Thêm ghi chú...');
    await notes.fill('Đã sửa xong máy');
    await notes.focus();

    await forceWindowOffset(page);
    await setViewportHeight(page, await page.evaluate(() => window.innerHeight - 300));
    // Grows, but stays 50px short of full height (e.g. QuickType bar toggling).
    await setViewportHeight(page, 'full', -50);
    await page.waitForTimeout(300);

    expect(await windowOffset(page)).toBe(OFFSET);
    expect(await scrollToCalls(page)).toBe(0);
    await expect(notes).toBeFocused();

    await cleanup(token, request, customerId);
  });
});
