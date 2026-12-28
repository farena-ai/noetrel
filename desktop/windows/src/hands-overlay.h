// Noetrel 9.1.0 Live Pilot: click-through topmost native desktop overlay for Windows.
// Excluded from screen capture (WDA_EXCLUDEFROMCAPTURE) so Sara never photographs her own highlights.
#pragma once
#include <string>
#include <vector>

namespace saraoverlay {

struct Annotation {
  std::string kind = "box";  // box, arrow, spotlight, badge, reticle, callout
  int x = 0, y = 0, w = 0, h = 0;
  int toX = 0, toY = 0;
  std::string label;
  int step = 0;
  unsigned int rgb = 0x38BDF8;  // 0xRRGGBB
};

void show(const std::vector<Annotation>& items, int ttlMs = 12000);
void clear();

}  // namespace saraoverlay
