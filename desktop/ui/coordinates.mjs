/**
 * Computes the rendered content rectangle inside an HTMLVideoElement using
 * `object-fit: contain` letterboxing, so remote pointer coordinates remain exact
 * across mismatched aspect ratios and mixed-DPI displays.
 */
export function computeVideoContentRect(elementRect, videoWidth, videoHeight) {
  const ew = Number(elementRect?.width) || 0;
  const eh = Number(elementRect?.height) || 0;
  const vw = Number(videoWidth) || 0;
  const vh = Number(videoHeight) || 0;
  if (ew <= 0 || eh <= 0 || vw <= 0 || vh <= 0) return null;

  const elementAspect = ew / eh;
  const videoAspect = vw / vh;

  let width = ew;
  let height = eh;
  let offsetX = 0;
  let offsetY = 0;

  if (elementAspect > videoAspect) {
    height = eh;
    width = eh * videoAspect;
    offsetX = (ew - width) / 2;
  } else {
    width = ew;
    height = ew / videoAspect;
    offsetY = (eh - height) / 2;
  }

  return {
    left: (Number(elementRect.left) || 0) + offsetX,
    top: (Number(elementRect.top) || 0) + offsetY,
    width,
    height
  };
}

/**
 * Maps a client pointer event (clientX, clientY) onto normalized [0, 1] remote
 * display coordinates accounting for letterboxing. Returns null if dimensions
 * are unavailable.
 */
export function mapPointerToRemote(clientX, clientY, elementRect, videoWidth, videoHeight) {
  const content = computeVideoContentRect(elementRect, videoWidth, videoHeight);
  if (!content || content.width <= 0 || content.height <= 0) return null;

  const x = Math.max(0, Math.min(1, (clientX - content.left) / content.width));
  const y = Math.max(0, Math.min(1, (clientY - content.top) / content.height));
  return { x, y };
}
