import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  WAYLAND_PORTAL_SOURCE_ID,
  isWaylandSession,
  buildWaylandPortalScreens,
  formatDesktopScreens,
  resolveDisplayCaptureSource
} = require('../desktop/display-sources.cjs');

test('isWaylandSession detects Linux Wayland sessions only', () => {
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland' }), true);
  assert.equal(isWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true);
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), false);
  assert.equal(isWaylandSession('win32', { WAYLAND_DISPLAY: 'wayland-0' }), false);
  assert.equal(isWaylandSession('darwin', { XDG_SESSION_TYPE: 'wayland' }), false);
});

test('buildWaylandPortalScreens returns a non-prompting portal descriptor', () => {
  const list = buildWaylandPortalScreens([{ id: 42, size: { width: 2560, height: 1440 }, scaleFactor: 2 }]);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, WAYLAND_PORTAL_SOURCE_ID);
  assert.equal(list[0].displayId, '42');
  assert.equal(list[0].width, 2560);
  assert.equal(list[0].height, 1440);
  assert.equal(list[0].waylandPortal, true);
});

test('resolveDisplayCaptureSource picks portal source on Wayland even when targetId is wayland-portal', async () => {
  let calls = 0;
  const portalSource = { id: 'screen:19:0', name: 'Built-in display' };
  const selected = await resolveDisplayCaptureSource({
    isWayland: true,
    targetId: WAYLAND_PORTAL_SOURCE_ID,
    autoOk: false,
    cachedSourcesById: new Map(),
    getSources: async () => {
      calls++;
      return [portalSource];
    }
  });
  assert.equal(calls, 1);
  assert.equal(selected, portalSource);

  const cancelled = await resolveDisplayCaptureSource({
    isWayland: true,
    targetId: WAYLAND_PORTAL_SOURCE_ID,
    autoOk: false,
    cachedSourcesById: new Map(),
    getSources: async () => []
  });
  assert.equal(cancelled, null);
});

test('resolveDisplayCaptureSource reuses cached source on X11/Windows without re-enumerating', async () => {
  const s1 = { id: 'screen:0:0', name: 'Display 1', display_id: '101' };
  const s2 = { id: 'screen:1:0', name: 'Display 2', display_id: '102' };
  const cache = new Map();
  const formatted = formatDesktopScreens([s1, s2], [
    { id: 101, size: { width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 102, size: { width: 2560, height: 1440 }, scaleFactor: 1 }
  ], cache);
  assert.equal(formatted[1].width, 2560);

  let fallbackCalls = 0;
  const hit = await resolveDisplayCaptureSource({
    isWayland: false,
    targetId: 'screen:1:0',
    autoOk: false,
    cachedSourcesById: cache,
    getSources: async () => {
      fallbackCalls++;
      return [s1, s2];
    }
  });
  assert.equal(hit, s2);
  assert.equal(fallbackCalls, 0);

  cache.clear();
  const miss = await resolveDisplayCaptureSource({
    isWayland: false,
    targetId: 'screen:1:0',
    autoOk: false,
    cachedSourcesById: cache,
    getSources: async () => {
      fallbackCalls++;
      return [s1, s2];
    }
  });
  assert.equal(miss, s2);
  assert.equal(fallbackCalls, 1);
});
