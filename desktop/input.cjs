const { spawn, execFileSync } = require('node:child_process');
const { screen } = require('electron');

/**
 * OS-level remote mouse and keyboard input injector across Windows, macOS, and Linux.
 * Strictly gated by `authorized` (explicit session approval + control permission).
 */
class InputInjector {
  constructor() {
    this.authorized = false;
    this.displayBounds = null;
    this.worker = null;
    this.heldKeys = new Set();
    this.lastClickAt = 0;
    this.lastClickButton = -1;
    this.clickState = 1;
  }

  authorize(displayId) {
    const displays = screen.getAllDisplays();
    const match = displays.find(d => String(d.id) === String(displayId)) ?? screen.getPrimaryDisplay();
    this.displayBounds = match.bounds;
    this.authorized = true;
  }

  updateDisplay(displayId) {
    if (!this.authorized) return;
    const displays = screen.getAllDisplays();
    const match = displays.find(d => String(d.id) === String(displayId));
    if (match) this.displayBounds = match.bounds;
  }

  releaseAll() {
    for (const keyInfo of [...this.heldKeys]) {
      try { this._sendRawKey(keyInfo, 'keyup'); } catch {}
    }
    this.heldKeys.clear();
  }

  revoke() {
    this.releaseAll();
    this.authorized = false;
    this.displayBounds = null;
    if (this.worker) {
      try { this.worker.kill(); } catch {}
      this.worker = null;
    }
  }

  mapPoint(nx, ny) {
    const bounds = this.displayBounds ?? screen.getPrimaryDisplay().bounds;
    const x = Math.round(bounds.x + Math.max(0, Math.min(1, Number(nx) || 0)) * bounds.width);
    const y = Math.round(bounds.y + Math.max(0, Math.min(1, Number(ny) || 0)) * bounds.height);
    return { x, y };
  }

  ensureLinuxTool() {
    if (this._linuxChecked) return this._linuxTool;
    this._linuxChecked = true;
    try {
      execFileSync('which', ['xdotool'], { stdio: 'ignore' });
      this._linuxTool = 'xdotool';
    } catch {
      this._linuxTool = null;
    }
    return this._linuxTool;
  }

  ensureDarwinWorker() {
    if (this.worker && !this.worker.killed) return this.worker;
    const swiftScript = `
import Foundation
import CoreGraphics
import ApplicationServices

guard AXIsProcessTrusted() else { exit(2) }
var flags = CGEventFlags()

func updateFlag(_ code: CGKeyCode, down: Bool) {
  let mask: CGEventFlags? = switch code {
  case 0x38, 0x3C: .maskShift
  case 0x3B, 0x3E: .maskControl
  case 0x3A, 0x3D: .maskAlternate
  case 0x37, 0x36: .maskCommand
  default: nil
  }
  if let mask {
    if down { flags.insert(mask) } else { flags.remove(mask) }
  }
}

while let line = readLine() {
  let p = line.split(separator: " ")
  guard let cmd = p.first else { continue }
  switch cmd {
  case "move" where p.count >= 3:
    let pt = CGPoint(x: Double(p[1]) ?? 0, y: Double(p[2]) ?? 0)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
  case "down" where p.count >= 5, "up" where p.count >= 5:
    let pt = CGPoint(x: Double(p[1]) ?? 0, y: Double(p[2]) ?? 0)
    let btn = Int(p[3]) ?? 0
    let clicks = Int64(p[4]) ?? 1
    let isDown = cmd == "down"
    let (type, cgBtn): (CGEventType, CGMouseButton) = switch btn {
    case 2: (isDown ? .rightMouseDown : .rightMouseUp, .right)
    case 1: (isDown ? .otherMouseDown : .otherMouseUp, .center)
    default: (isDown ? .leftMouseDown : .leftMouseUp, .left)
    }
    if let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: cgBtn) {
      ev.setIntegerValueField(.mouseEventClickState, value: clicks)
      ev.flags = flags
      ev.post(tap: .cghidEventTap)
    }
  case "wheel" where p.count >= 3:
    let dy = Int32(p[1]) ?? 0
    let dx = Int32(p[2]) ?? 0
    CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)?.post(tap: .cghidEventTap)
  case "key" where p.count >= 3:
    if let vk = UInt16(p[1]) {
      let down = p[2] == "down"
      updateFlag(vk, down: down)
      if let ev = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: down) {
        ev.flags = flags
        ev.post(tap: .cghidEventTap)
      }
    }
  default: break
  }
}
`;
    this.worker = spawn('swift', ['-e', swiftScript], { stdio: ['pipe', 'ignore', 'ignore'] });
    this.worker.on('exit', () => { this.worker = null; });
    return this.worker;
  }

  ensureWindowsWorker() {
    if (this.worker && !this.worker.killed) return this.worker;
    const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DeskanyInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
while ($line = [Console]::In.ReadLine()) {
  $parts = $line.Split(' ')
  switch ($parts[0]) {
    'move' { [DeskanyInput]::SetCursorPos([int]$parts[1], [int]$parts[2]) | Out-Null }
    'down' {
      [DeskanyInput]::SetCursorPos([int]$parts[1], [int]$parts[2]) | Out-Null
      $f = if ($parts[3] -eq '2') { 0x0008 } elseif ($parts[3] -eq '1') { 0x0020 } else { 0x0002 }
      [DeskanyInput]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero)
    }
    'up' {
      [DeskanyInput]::SetCursorPos([int]$parts[1], [int]$parts[2]) | Out-Null
      $f = if ($parts[3] -eq '2') { 0x0010 } elseif ($parts[3] -eq '1') { 0x0040 } else { 0x0004 }
      [DeskanyInput]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero)
    }
    'wheel' {
      [DeskanyInput]::mouse_event(0x0800, 0, 0, [int]$parts[1], [UIntPtr]::Zero)
    }
    'key' {
      $vk = [byte][int]$parts[1]
      $f = if ($parts[2] -eq 'up') { 2 } else { 0 }
      [DeskanyInput]::keybd_event($vk, 0, $f, [UIntPtr]::Zero)
    }
  }
}
`;
    this.worker = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'ignore', 'ignore']
    });
    this.worker.on('exit', () => { this.worker = null; });
    return this.worker;
  }

  _sendRawKey(event, kind) {
    const platform = process.platform;
    if (platform === 'linux' && this.ensureLinuxTool() === 'xdotool') {
      const key = mapX11Key(event.key);
      if (key) {
        const child = spawn('xdotool', [kind === 'keydown' ? 'keydown' : 'keyup', key], { stdio: 'ignore' });
        child.on('error', () => {});
      }
      return true;
    }
    if (platform === 'win32') {
      const w = this.ensureWindowsWorker();
      const vk = Number(event.keyCode);
      if (w?.stdin?.writable && vk > 0 && vk < 256) {
        w.stdin.write(`key ${vk} ${kind === 'keyup' ? 'up' : 'down'}\n`);
      }
      return true;
    }
    if (platform === 'darwin') {
      const w = this.ensureDarwinWorker();
      const vk = mapMacKeyCode(event.code);
      if (w?.stdin?.writable && vk !== null) {
        w.stdin.write(`key ${vk} ${kind === 'keyup' ? 'up' : 'down'}\n`);
      }
      return true;
    }
    return false;
  }

  inject(event) {
    if (!this.authorized || !event || typeof event !== 'object') return false;
    if (event.kind === 'releaseall') {
      this.releaseAll();
      return true;
    }

    const platform = process.platform;
    if (event.kind === 'keydown' || event.kind === 'keyup') {
      const token = `${event.code || ''}|${event.key || ''}|${event.keyCode || ''}`;
      if (event.kind === 'keydown') this.heldKeys.add(JSON.stringify({ code: event.code, key: event.key, keyCode: event.keyCode }));
      else {
        for (const item of this.heldKeys) {
          const parsed = JSON.parse(item);
          if (`${parsed.code || ''}|${parsed.key || ''}|${parsed.keyCode || ''}` === token) {
            this.heldKeys.delete(item);
          }
        }
      }
      return this._sendRawKey(event, event.kind);
    }

    if (event.kind === 'mousedown') {
      const now = Date.now();
      const btn = Number(event.button) || 0;
      if (btn === this.lastClickButton && now - this.lastClickAt < 500) {
        this.clickState = Math.min(3, this.clickState + 1);
      } else {
        this.clickState = 1;
      }
      this.lastClickAt = now;
      this.lastClickButton = btn;
    }

    if (platform === 'linux') {
      if (this.ensureLinuxTool() !== 'xdotool') return false;
      const runXdo = args => {
        const child = spawn('xdotool', args, { stdio: 'ignore' });
        child.on('error', () => {});
      };
      if (event.kind === 'mousemove') {
        const { x, y } = this.mapPoint(event.x, event.y);
        runXdo(['mousemove', String(x), String(y)]);
      } else if (event.kind === 'mousedown' || event.kind === 'mouseup') {
        const { x, y } = this.mapPoint(event.x, event.y);
        const btn = event.button === 2 ? '3' : event.button === 1 ? '2' : '1';
        runXdo(['mousemove', String(x), String(y), event.kind === 'mousedown' ? 'mousedown' : 'mouseup', btn]);
      } else if (event.kind === 'wheel') {
        const btn = Number(event.deltaY) < 0 ? '4' : '5';
        runXdo(['click', btn]);
      }
      return true;
    }

    if (platform === 'win32') {
      const w = this.ensureWindowsWorker();
      if (!w?.stdin?.writable) return false;
      if (event.kind === 'mousemove') {
        const { x, y } = this.mapPoint(event.x, event.y);
        w.stdin.write(`move ${x} ${y}\n`);
      } else if (event.kind === 'mousedown' || event.kind === 'mouseup') {
        const { x, y } = this.mapPoint(event.x, event.y);
        w.stdin.write(`${event.kind === 'mousedown' ? 'down' : 'up'} ${x} ${y} ${Number(event.button) || 0}\n`);
      } else if (event.kind === 'wheel') {
        const delta = Math.round(-(Number(event.deltaY) || 0));
        w.stdin.write(`wheel ${delta}\n`);
      }
      return true;
    }

    if (platform === 'darwin') {
      const w = this.ensureDarwinWorker();
      if (!w?.stdin?.writable) return false;
      if (event.kind === 'mousemove') {
        const { x, y } = this.mapPoint(event.x, event.y);
        w.stdin.write(`move ${x} ${y}\n`);
      } else if (event.kind === 'mousedown' || event.kind === 'mouseup') {
        const { x, y } = this.mapPoint(event.x, event.y);
        w.stdin.write(`${event.kind === 'mousedown' ? 'down' : 'up'} ${x} ${y} ${Number(event.button) || 0} ${this.clickState}\n`);
      } else if (event.kind === 'wheel') {
        const dy = Math.max(-120, Math.min(120, Math.round(-(Number(event.deltaY) || 0))));
        const dx = Math.max(-120, Math.min(120, Math.round(-(Number(event.deltaX) || 0))));
        w.stdin.write(`wheel ${dy} ${dx}\n`);
      }
      return true;
    }

    return false;
  }
}

function mapX11Key(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > 24) return null;
  const map = {
    Enter: 'Return', Backspace: 'BackSpace', Tab: 'Tab', Escape: 'Escape',
    Delete: 'Delete', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Home: 'Home', End: 'End', PageUp: 'Page_Up', PageDown: 'Page_Down',
    Shift: 'Shift_L', Control: 'Control_L', Alt: 'Alt_L', Meta: 'Super_L', ' ': 'space'
  };
  if (map[key]) return map[key];
  if (/^[a-zA-Z0-9]$/.test(key)) return key;
  if (/^F([1-9]|1[0-2])$/.test(key)) return key;
  return null;
}

function mapMacKeyCode(code) {
  const map = {
    KeyA: 0x00, KeyS: 0x01, KeyD: 0x02, KeyF: 0x03, KeyH: 0x04, KeyG: 0x05,
    KeyZ: 0x06, KeyX: 0x07, KeyC: 0x08, KeyV: 0x09, KeyB: 0x0B, KeyQ: 0x0C,
    KeyW: 0x0D, KeyE: 0x0E, KeyR: 0x0F, KeyY: 0x10, KeyT: 0x11,
    Digit1: 0x12, Digit2: 0x13, Digit3: 0x14, Digit4: 0x15, Digit6: 0x16,
    Digit5: 0x17, Equal: 0x18, Digit9: 0x19, Digit7: 0x1A, Minus: 0x1B,
    Digit8: 0x1C, Digit0: 0x1D, BracketRight: 0x1E, KeyO: 0x1F, KeyU: 0x20,
    BracketLeft: 0x21, KeyI: 0x22, KeyP: 0x23, Enter: 0x24, KeyL: 0x25,
    KeyJ: 0x26, Quote: 0x27, KeyK: 0x28, Semicolon: 0x29, Backslash: 0x2A,
    Comma: 0x2B, Slash: 0x2C, KeyN: 0x2D, KeyM: 0x2E, Period: 0x2F,
    Tab: 0x30, Space: 0x31, Backquote: 0x32, Backspace: 0x33, Escape: 0x35,
    MetaRight: 0x36, MetaLeft: 0x37, ShiftLeft: 0x38, CapsLock: 0x39, AltLeft: 0x3A,
    ControlLeft: 0x3B, ShiftRight: 0x3C, AltRight: 0x3D, ControlRight: 0x3E,
    F1: 0x7A, F2: 0x78, F3: 0x63, F4: 0x76, F5: 0x60, F6: 0x61, F7: 0x62,
    F8: 0x64, F9: 0x65, F10: 0x6D, F11: 0x67, F12: 0x6F,
    Delete: 0x75, Home: 0x73, End: 0x77, PageUp: 0x74, PageDown: 0x79,
    ArrowLeft: 0x7B, ArrowRight: 0x7C, ArrowDown: 0x7D, ArrowUp: 0x7E
  };
  return code in map ? map[code] : null;
}

module.exports = { InputInjector, mapMacKeyCode, mapX11Key };
