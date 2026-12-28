// Noetrel 9.1.0 Live Pilot: borderless click-through native desktop overlay for macOS.
// sharingType = .none ensures ScreenCaptureKit / CGWindow never captures Sara's own highlights.
import AppKit
import Foundation

struct PilotOverlayItem {
  let kind: String   // box, arrow, spotlight, badge, reticle, callout
  let x: CGFloat
  let y: CGFloat
  let w: CGFloat
  let h: CGFloat
  let toX: CGFloat
  let toY: CGFloat
  let label: String
  let step: Int
  let color: NSColor
}

private final class PilotOverlayView: NSView {
  var items: [PilotOverlayItem] = []

  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.clear.setFill()
    dirtyRect.fill()

    for item in items {
      item.color.setStroke()
      item.color.setFill()
      let w = item.w > 0 ? item.w : 44
      let h = item.h > 0 ? item.h : 44

      if item.kind == "arrow" {
        let end = CGPoint(x: item.toX > 0 ? item.toX : item.x + 80, y: item.toY > 0 ? item.toY : item.y + 40)
        let path = NSBezierPath()
        path.lineWidth = 4
        path.move(to: CGPoint(x: item.x, y: item.y))
        path.line(to: end)
        path.stroke()
        let angle = atan2(end.y - item.y, end.x - item.x)
        let head: CGFloat = 15
        let tri = NSBezierPath()
        tri.move(to: end)
        tri.line(to: CGPoint(x: end.x - head * cos(angle - 0.45), y: end.y - head * sin(angle - 0.45)))
        tri.line(to: CGPoint(x: end.x - head * cos(angle + 0.45), y: end.y - head * sin(angle + 0.45)))
        tri.close()
        tri.fill()
        if !item.label.isEmpty { drawPill(item.label, at: CGPoint(x: item.x, y: max(8, item.y - 32)), accent: item.color) }
      } else if item.kind == "reticle" {
        let cx = item.x + (item.w > 0 ? w / 2 : 0)
        let cy = item.y + (item.h > 0 ? h / 2 : 0)
        let outer = NSBezierPath(ovalIn: NSRect(x: cx - 18, y: cy - 18, width: 36, height: 36))
        outer.lineWidth = 3
        outer.stroke()
        let inner = NSBezierPath(ovalIn: NSRect(x: cx - 6, y: cy - 6, width: 12, height: 12))
        inner.lineWidth = 2
        inner.stroke()
        if !item.label.isEmpty { drawPill(item.label, at: CGPoint(x: cx + 24, y: max(8, cy - 14)), accent: item.color) }
      } else if item.kind == "callout" {
        drawPill(item.label.isEmpty ? "Look here" : item.label, at: CGPoint(x: item.x, y: item.y), accent: item.color)
      } else {
        let rect = NSRect(x: item.x - 3, y: item.y - 3, width: w + 6, height: h + 6)
        let box = NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10)
        box.lineWidth = item.kind == "spotlight" ? 5 : 3
        box.stroke()
        if item.step > 0 {
          let circle = NSBezierPath(ovalIn: NSRect(x: item.x - 14, y: item.y - 14, width: 28, height: 28))
          item.color.setFill()
          circle.fill()
          let num = NSString(string: "\(item.step)")
          let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 13), .foregroundColor: NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1)]
          let sz = num.size(withAttributes: attrs)
          num.draw(at: CGPoint(x: item.x - sz.width / 2, y: item.y - sz.height / 2), withAttributes: attrs)
        }
        if !item.label.isEmpty {
          let ly = item.y >= 40 ? item.y - 34 : item.y + h + 8
          drawPill(item.label, at: CGPoint(x: item.x + (item.step > 0 ? 18 : 0), y: ly), accent: item.color)
        }
      }
    }
  }

  private func drawPill(_ text: String, at origin: CGPoint, accent: NSColor) {
    let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.white]
    let ns = NSString(string: text)
    let sz = ns.size(withAttributes: attrs)
    let rect = NSRect(x: max(8, origin.x), y: max(8, origin.y), width: sz.width + 20, height: sz.height + 10)
    let bg = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)
    NSColor(calibratedRed: 0.07, green: 0.09, blue: 0.13, alpha: 0.92).setFill()
    bg.fill()
    accent.setStroke()
    bg.lineWidth = 2
    bg.stroke()
    ns.draw(at: CGPoint(x: rect.minX + 10, y: rect.minY + 5), withAttributes: attrs)
  }
}

final class HandsOverlay {
  static let shared = HandsOverlay()
  private var window: NSWindow?
  private var view: PilotOverlayView?
  private var timer: Timer?

  static func parseHexColor(_ raw: String?) -> NSColor {
    guard let s = raw?.trimmingCharacters(in: .whitespaces), s.count == 7, s.hasPrefix("#"), let val = UInt32(s.dropFirst(), radix: 16) else {
      return NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1)
    }
    return NSColor(calibratedRed: CGFloat((val >> 16) & 0xFF) / 255, green: CGFloat((val >> 8) & 0xFF) / 255, blue: CGFloat(val & 0xFF) / 255, alpha: 1)
  }

  func show(_ items: [PilotOverlayItem], ttlMs: Int = 12_000) {
    DispatchQueue.main.async {
      self.timer?.invalidate()
      self.timer = nil
      guard !items.isEmpty else {
        self.window?.orderOut(nil)
        return
      }
      let frame = NSScreen.screens.reduce(NSRect.zero) { $0.union($1.frame) }
      if self.window == nil {
        let w = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        w.isOpaque = false
        w.backgroundColor = .clear
        w.hasShadow = false
        w.ignoresMouseEvents = true
        w.level = .floating
        w.sharingType = .none
        w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let v = PilotOverlayView(frame: NSRect(origin: .zero, size: frame.size))
        w.contentView = v
        self.window = w
        self.view = v
      }
      self.window?.setFrame(frame, display: false)
      self.view?.frame = NSRect(origin: .zero, size: frame.size)
      self.view?.items = items
      self.view?.needsDisplay = true
      self.window?.orderFrontRegardless()
      let sec = max(1.0, min(60.0, Double(ttlMs) / 1000.0))
      self.timer = Timer.scheduledTimer(withTimeInterval: sec, repeats: false) { [weak self] _ in
        self?.clear()
      }
    }
  }

  func clear() {
    DispatchQueue.main.async {
      self.timer?.invalidate()
      self.timer = nil
      self.view?.items = []
      self.window?.orderOut(nil)
    }
  }
}
