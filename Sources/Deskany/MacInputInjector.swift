import Foundation
import CoreGraphics
import ApplicationServices

@MainActor
final class MacInputInjector {
    private(set) var authorized = false
    private var displayBounds: CGRect = CGDisplayBounds(CGMainDisplayID())
    private var flags = CGEventFlags()
    private var heldKeyCodes = Set<CGKeyCode>()
    private var lastClickTime = Date.distantPast
    private var lastClickButton = -1
    private var clickState: Int64 = 1

    static var hasAccessibilityPermission: Bool {
        AXIsProcessTrusted()
    }

    static func promptAccessibilityIfNeeded() -> Bool {
        let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    func authorize(displayID: CGDirectDisplayID) {
        updateDisplay(displayID)
        authorized = true
    }

    func updateDisplay(_ displayID: CGDirectDisplayID) {
        let bounds = CGDisplayBounds(displayID)
        displayBounds = bounds.isEmpty ? CGDisplayBounds(CGMainDisplayID()) : bounds
    }

    func releaseAll() {
        if Self.hasAccessibilityPermission {
            for vk in heldKeyCodes {
                CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: false)?.post(tap: .cghidEventTap)
            }
        }
        heldKeyCodes.removeAll()
        flags = CGEventFlags()
    }

    func revoke() {
        releaseAll()
        authorized = false
    }

    func inject(_ event: [String: Any]) {
        guard authorized, Self.hasAccessibilityPermission, let kind = event["kind"] as? String else { return }

        switch kind {
        case "releaseall":
            releaseAll()

        case "mousemove":
            let point = mapPoint(x: event["x"] as? Double ?? 0, y: event["y"] as? Double ?? 0)
            if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
                ev.flags = flags
                ev.post(tap: .cghidEventTap)
            }

        case "mousedown", "mouseup":
            let point = mapPoint(x: event["x"] as? Double ?? 0, y: event["y"] as? Double ?? 0)
            let btn = event["button"] as? Int ?? 0
            let isDown = kind == "mousedown"
            if isDown {
                let now = Date()
                if btn == lastClickButton && now.timeIntervalSince(lastClickTime) < 0.5 {
                    clickState = min(3, clickState + 1)
                } else {
                    clickState = 1
                }
                lastClickTime = now
                lastClickButton = btn
            }
            let (type, cgBtn): (CGEventType, CGMouseButton) = switch btn {
            case 2: (isDown ? .rightMouseDown : .rightMouseUp, .right)
            case 1: (isDown ? .otherMouseDown : .otherMouseUp, .center)
            default: (isDown ? .leftMouseDown : .leftMouseUp, .left)
            }
            if let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: cgBtn) {
                ev.setIntegerValueField(.mouseEventClickState, value: clickState)
                ev.flags = flags
                ev.post(tap: .cghidEventTap)
            }

        case "wheel":
            let dy = Int32((event["deltaY"] as? Double ?? 0).clamped(to: -120...120))
            let dx = Int32((event["deltaX"] as? Double ?? 0).clamped(to: -120...120))
            CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)?.post(tap: .cghidEventTap)

        case "keydown", "keyup":
            if let code = event["code"] as? String, let vk = Self.keyCode(for: code) {
                let down = kind == "keydown"
                if down { heldKeyCodes.insert(vk) } else { heldKeyCodes.remove(vk) }
                updateModifierFlag(for: vk, down: down)
                if let ev = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: down) {
                    ev.flags = flags
                    ev.post(tap: .cghidEventTap)
                }
            }

        default:
            break
        }
    }

    private func updateModifierFlag(for vk: CGKeyCode, down: Bool) {
        let mask: CGEventFlags? = switch vk {
        case 0x38, 0x3C: .maskShift
        case 0x3B, 0x3E: .maskControl
        case 0x3A, 0x3D: .maskAlternate
        case 0x37, 0x36: .maskCommand
        default: nil
        }
        guard let mask else { return }
        if down { flags.insert(mask) } else { flags.remove(mask) }
    }

    private func mapPoint(x: Double, y: Double) -> CGPoint {
        let nx = x.clamped(to: 0...1)
        let ny = y.clamped(to: 0...1)
        return CGPoint(
            x: displayBounds.origin.x + nx * displayBounds.width,
            y: displayBounds.origin.y + ny * displayBounds.height
        )
    }

    static func keyCode(for code: String) -> CGKeyCode? {
        let map: [String: CGKeyCode] = [
            "KeyA": 0x00, "KeyS": 0x01, "KeyD": 0x02, "KeyF": 0x03, "KeyH": 0x04, "KeyG": 0x05,
            "KeyZ": 0x06, "KeyX": 0x07, "KeyC": 0x08, "KeyV": 0x09, "KeyB": 0x0B, "KeyQ": 0x0C,
            "KeyW": 0x0D, "KeyE": 0x0E, "KeyR": 0x0F, "KeyY": 0x10, "KeyT": 0x11,
            "Digit1": 0x12, "Digit2": 0x13, "Digit3": 0x14, "Digit4": 0x15, "Digit6": 0x16,
            "Digit5": 0x17, "Equal": 0x18, "Digit9": 0x19, "Digit7": 0x1A, "Minus": 0x1B,
            "Digit8": 0x1C, "Digit0": 0x1D, "BracketRight": 0x1E, "KeyO": 0x1F, "KeyU": 0x20,
            "BracketLeft": 0x21, "KeyI": 0x22, "KeyP": 0x23, "Enter": 0x24, "KeyL": 0x25,
            "KeyJ": 0x26, "Quote": 0x27, "KeyK": 0x28, "Semicolon": 0x29, "Backslash": 0x2A,
            "Comma": 0x2B, "Slash": 0x2C, "KeyN": 0x2D, "KeyM": 0x2E, "Period": 0x2F,
            "Tab": 0x30, "Space": 0x31, "Backquote": 0x32, "Backspace": 0x33, "Escape": 0x35,
            "MetaRight": 0x36, "MetaLeft": 0x37, "ShiftLeft": 0x38, "CapsLock": 0x39, "AltLeft": 0x3A,
            "ControlLeft": 0x3B, "ShiftRight": 0x3C, "AltRight": 0x3D, "ControlRight": 0x3E,
            "F1": 0x7A, "F2": 0x78, "F3": 0x63, "F4": 0x76, "F5": 0x60, "F6": 0x61, "F7": 0x62,
            "F8": 0x64, "F9": 0x65, "F10": 0x6D, "F11": 0x67, "F12": 0x6F,
            "Delete": 0x75, "Home": 0x73, "End": 0x77, "PageUp": 0x74, "PageDown": 0x79,
            "ArrowLeft": 0x7B, "ArrowRight": 0x7C, "ArrowDown": 0x7D, "ArrowUp": 0x7E
        ]
        return map[code]
    }
}

private extension Comparable {
    func clamped(to range: ClosedRange<Self>) -> Self {
        min(max(self, range.lowerBound), range.upperBound)
    }
}
