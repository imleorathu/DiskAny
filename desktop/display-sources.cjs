const WAYLAND_PORTAL_SOURCE_ID = 'wayland-portal';

/**
 * Returns true when running under a Linux Wayland session where Chromium
 * invokes xdg-desktop-portal on desktopCapturer enumeration.
 */
function isWaylandSession(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return false;
  return Boolean(env?.WAYLAND_DISPLAY) || String(env?.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
}

/**
 * Builds a single virtual screen descriptor for Wayland so Deskany does not
 * trigger an xdg-desktop-portal picker before the user clicks Approve.
 */
function buildWaylandPortalScreens(displays = []) {
  const primary = Array.isArray(displays) ? displays[0] : null;
  return [{
    id: WAYLAND_PORTAL_SOURCE_ID,
    displayId: String(primary?.id || ''),
    name: 'System Screen Picker (opens on Approve)',
    width: primary?.size?.width ?? 0,
    height: primary?.size?.height ?? 0,
    scaleFactor: primary?.scaleFactor ?? 1,
    waylandPortal: true
  }];
}

/**
 * Formats DesktopCapturerSource objects into serializable screen descriptors
 * and refreshes the lookup cache for subsequent getDisplayMedia fulfillment.
 */
function formatDesktopScreens(sources = [], displays = [], cacheMap = null) {
  if (cacheMap) cacheMap.clear();
  return sources.map(source => {
    if (cacheMap) cacheMap.set(source.id, source);
    const match = displays.find(d => String(d.id) === String(source.display_id));
    return {
      id: source.id,
      displayId: source.display_id || String(match?.id || ''),
      name: source.name,
      width: match?.size?.width ?? 0,
      height: match?.size?.height ?? 0,
      scaleFactor: match?.scaleFactor ?? 1,
      waylandPortal: false
    };
  });
}

/**
 * Resolves the DesktopCapturerSource passed to Electron's display media callback.
 * On Wayland, triggers getSources once inside getDisplayMedia and picks the
 * portal-authorized source instead of failing to match the synthetic portal ID.
 * On X11/Windows/macOS, reuses cached sources before re-enumerating.
 */
async function resolveDisplayCaptureSource({
  isWayland,
  targetId,
  autoOk,
  cachedSourcesById,
  getSources
}) {
  if (isWayland) {
    const sources = await getSources();
    if (!Array.isArray(sources) || !sources.length) return null;
    if (targetId && targetId !== WAYLAND_PORTAL_SOURCE_ID) {
      return sources.find(s => s.id === targetId) || sources[0];
    }
    return sources[0];
  }

  if (targetId && cachedSourcesById?.has(targetId)) {
    return cachedSourcesById.get(targetId);
  }
  if (!targetId && autoOk && cachedSourcesById?.size) {
    return cachedSourcesById.values().next().value;
  }

  const sources = await getSources();
  if (!Array.isArray(sources) || !sources.length) return null;
  if (cachedSourcesById) {
    cachedSourcesById.clear();
    for (const s of sources) cachedSourcesById.set(s.id, s);
  }
  if (targetId && targetId !== WAYLAND_PORTAL_SOURCE_ID) {
    return sources.find(s => s.id === targetId) || null;
  }
  return sources[0];
}

module.exports = {
  WAYLAND_PORTAL_SOURCE_ID,
  isWaylandSession,
  buildWaylandPortalScreens,
  formatDesktopScreens,
  resolveDisplayCaptureSource
};
