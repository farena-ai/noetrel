// Noetrel 9.1.0 Live Pilot: Win32 layered click-through desktop annotation overlay.
#include "hands-overlay.h"
#define NOMINMAX
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <mutex>
#include <thread>

namespace saraoverlay {
namespace {

constexpr UINT WM_OVERLAY_UPDATE = WM_APP + 77;
constexpr UINT_PTR kFadeTimerId = 101;
constexpr COLORREF kTransparentKey = RGB(1, 0, 1);

std::mutex g_mu;
std::vector<Annotation> g_items;
int g_ttlMs = 12000;
HWND g_hwnd = nullptr;
bool g_threadStarted = false;

std::wstring toWide(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
  if (n <= 0) return {};
  std::wstring out(n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), out.data(), n);
  return out;
}

COLORREF toColorRef(unsigned int rgb) {
  return RGB((rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF);
}

void drawPillLabel(HDC hdc, int x, int y, const std::wstring& text, COLORREF accent) {
  if (text.empty()) return;
  HFONT font = CreateFontW(-15, 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS,
                           CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");
  HGDIOBJ oldFont = SelectObject(hdc, font);
  SIZE sz{};
  GetTextExtentPoint32W(hdc, text.c_str(), (int)text.size(), &sz);
  int padX = 10, padY = 5;
  int bx = std::max(8, x);
  int by = std::max(8, y);
  RECT r{bx, by, bx + sz.cx + padX * 2, by + sz.cy + padY * 2};
  HBRUSH bg = CreateSolidBrush(RGB(18, 22, 32));
  HPEN border = CreatePen(PS_SOLID, 2, accent);
  HGDIOBJ oldBrush = SelectObject(hdc, bg);
  HGDIOBJ oldPen = SelectObject(hdc, border);
  RoundRect(hdc, r.left, r.top, r.right, r.bottom, 10, 10);
  SetBkMode(hdc, TRANSPARENT);
  SetTextColor(hdc, RGB(248, 250, 252));
  RECT tr{r.left + padX, r.top + padY, r.right - padX, r.bottom - padY};
  DrawTextW(hdc, text.c_str(), (int)text.size(), &tr, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
  SelectObject(hdc, oldPen);
  SelectObject(hdc, oldBrush);
  SelectObject(hdc, oldFont);
  DeleteObject(border);
  DeleteObject(bg);
  DeleteObject(font);
}

void drawArrow(HDC hdc, int x1, int y1, int x2, int y2, COLORREF accent) {
  HPEN pen = CreatePen(PS_SOLID, 4, accent);
  HGDIOBJ oldPen = SelectObject(hdc, pen);
  MoveToEx(hdc, x1, y1, nullptr);
  LineTo(hdc, x2, y2);
  double angle = std::atan2((double)(y2 - y1), (double)(x2 - x1));
  double head = 16.0;
  POINT tri[3];
  tri[0] = {x2, y2};
  tri[1] = {x2 - (LONG)(head * std::cos(angle - 0.45)), y2 - (LONG)(head * std::sin(angle - 0.45))};
  tri[2] = {x2 - (LONG)(head * std::cos(angle + 0.45)), y2 - (LONG)(head * std::sin(angle + 0.45))};
  HBRUSH fill = CreateSolidBrush(accent);
  HGDIOBJ oldBrush = SelectObject(hdc, fill);
  Polygon(hdc, tri, 3);
  SelectObject(hdc, oldBrush);
  SelectObject(hdc, oldPen);
  DeleteObject(fill);
  DeleteObject(pen);
}

void paintOverlay(HWND hwnd) {
  PAINTSTRUCT ps;
  HDC hdc = BeginPaint(hwnd, &ps);
  RECT rc{};
  GetClientRect(hwnd, &rc);
  HBRUSH clearBr = CreateSolidBrush(kTransparentKey);
  FillRect(hdc, &rc, clearBr);
  DeleteObject(clearBr);

  std::vector<Annotation> items;
  {
    std::lock_guard<std::mutex> lk(g_mu);
    items = g_items;
  }

  int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
  int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);

  for (const auto& a : items) {
    COLORREF accent = toColorRef(a.rgb);
    if (accent == kTransparentKey) accent = RGB(56, 189, 248);
    int lx = a.x - vx;
    int ly = a.y - vy;
    int lw = a.w > 0 ? a.w : 44;
    int lh = a.h > 0 ? a.h : 44;

    if (a.kind == "arrow") {
      int tx = (a.toX > 0 ? a.toX : a.x + 80) - vx;
      int ty = (a.toY > 0 ? a.toY : a.y + 40) - vy;
      drawArrow(hdc, lx, ly, tx, ty, accent);
      if (!a.label.empty()) drawPillLabel(hdc, lx, ly - 32, toWide(a.label), accent);
    } else if (a.kind == "reticle") {
      int cx = lx + (a.w > 0 ? lw / 2 : 0);
      int cy = ly + (a.h > 0 ? lh / 2 : 0);
      HPEN pen = CreatePen(PS_SOLID, 3, accent);
      HGDIOBJ oldPen = SelectObject(hdc, pen);
      HGDIOBJ oldBrush = SelectObject(hdc, GetStockObject(HOLLOW_BRUSH));
      Ellipse(hdc, cx - 18, cy - 18, cx + 18, cy + 18);
      Ellipse(hdc, cx - 6, cy - 6, cx + 6, cy + 6);
      MoveToEx(hdc, cx - 26, cy, nullptr); LineTo(hdc, cx - 10, cy);
      MoveToEx(hdc, cx + 10, cy, nullptr); LineTo(hdc, cx + 26, cy);
      MoveToEx(hdc, cx, cy - 26, nullptr); LineTo(hdc, cx, cy - 10);
      MoveToEx(hdc, cx, cy + 10, nullptr); LineTo(hdc, cx, cy + 26);
      SelectObject(hdc, oldBrush);
      SelectObject(hdc, oldPen);
      DeleteObject(pen);
      if (!a.label.empty()) drawPillLabel(hdc, cx + 24, cy - 14, toWide(a.label), accent);
    } else if (a.kind == "callout") {
      drawPillLabel(hdc, lx, ly, toWide(a.label.empty() ? "Look here" : a.label), accent);
    } else {
      // box, spotlight, badge
      HPEN outer = CreatePen(PS_SOLID, a.kind == "spotlight" ? 5 : 3, accent);
      HGDIOBJ oldPen = SelectObject(hdc, outer);
      HGDIOBJ oldBrush = SelectObject(hdc, GetStockObject(HOLLOW_BRUSH));
      RoundRect(hdc, lx - 3, ly - 3, lx + lw + 3, ly + lh + 3, 10, 10);
      SelectObject(hdc, oldBrush);
      SelectObject(hdc, oldPen);
      DeleteObject(outer);

      if (a.step > 0) {
        HBRUSH badgeBr = CreateSolidBrush(accent);
        HPEN badgePen = CreatePen(PS_SOLID, 1, RGB(15, 23, 42));
        HGDIOBJ ob = SelectObject(hdc, badgeBr);
        HGDIOBJ op = SelectObject(hdc, badgePen);
        Ellipse(hdc, lx - 14, ly - 14, lx + 14, ly + 14);
        std::wstring num = std::to_wstring(a.step);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, RGB(15, 23, 42));
        RECT nr{lx - 14, ly - 14, lx + 14, ly + 14};
        DrawTextW(hdc, num.c_str(), (int)num.size(), &nr, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        SelectObject(hdc, op);
        SelectObject(hdc, ob);
        DeleteObject(badgePen);
        DeleteObject(badgeBr);
      }
      if (!a.label.empty()) {
        int labelY = ly >= 40 ? ly - 34 : ly + lh + 8;
        drawPillLabel(hdc, lx + (a.step > 0 ? 18 : 0), labelY, toWide(a.label), accent);
      }
    }
  }
  EndPaint(hwnd, &ps);
}

LRESULT CALLBACK overlayProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_PAINT:
      paintOverlay(hwnd);
      return 0;
    case WM_OVERLAY_UPDATE: {
      bool hasItems = false;
      int ttl = 12000;
      {
        std::lock_guard<std::mutex> lk(g_mu);
        hasItems = !g_items.empty();
        ttl = g_ttlMs;
      }
      KillTimer(hwnd, kFadeTimerId);
      if (hasItems) {
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        SetWindowPos(hwnd, HWND_TOPMOST, vx, vy, vw, vh, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        InvalidateRect(hwnd, nullptr, TRUE);
        SetTimer(hwnd, kFadeTimerId, (UINT)std::clamp(ttl, 1000, 60000), nullptr);
      } else {
        ShowWindow(hwnd, SW_HIDE);
      }
      return 0;
    }
    case WM_TIMER:
      if (wp == kFadeTimerId) {
        KillTimer(hwnd, kFadeTimerId);
        {
          std::lock_guard<std::mutex> lk(g_mu);
          g_items.clear();
        }
        ShowWindow(hwnd, SW_HIDE);
      }
      return 0;
    default:
      return DefWindowProcW(hwnd, msg, wp, lp);
  }
}

void ensureThread() {
  std::lock_guard<std::mutex> lk(g_mu);
  if (g_threadStarted) return;
  g_threadStarted = true;
  std::thread([] {
    WNDCLASSEXW wc{sizeof(wc)};
    wc.lpfnWndProc = overlayProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"LivePilotOverlay";
    RegisterClassExW(&wc);
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    HWND h = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
        wc.lpszClassName, L"", WS_POPUP, vx, vy, vw, vh, nullptr, nullptr, wc.hInstance, nullptr);
    if (!h) return;
    SetLayeredWindowAttributes(h, kTransparentKey, 0, LWA_COLORKEY);
    SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
    {
      std::lock_guard<std::mutex> lk2(g_mu);
      g_hwnd = h;
      if (!g_items.empty()) PostMessageW(h, WM_OVERLAY_UPDATE, 0, 0);
    }
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  }).detach();
}

}  // namespace

void show(const std::vector<Annotation>& items, int ttlMs) {
  ensureThread();
  HWND h = nullptr;
  {
    std::lock_guard<std::mutex> lk(g_mu);
    g_items = items;
    g_ttlMs = std::clamp(ttlMs, 1000, 60000);
    h = g_hwnd;
  }
  if (h) PostMessageW(h, WM_OVERLAY_UPDATE, 0, 0);
}

void clear() {
  HWND h = nullptr;
  {
    std::lock_guard<std::mutex> lk(g_mu);
    g_items.clear();
    h = g_hwnd;
  }
  if (h) PostMessageW(h, WM_OVERLAY_UPDATE, 0, 0);
}

}  // namespace saraoverlay
