#include "net.h"

#include <DNSServer.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>

#include "board.h"
#include "config.h"
#include "epd.h"
#include "setup_screen.h"

static const char *kSetupAp = "Photoframe-Setup";   // must match tools/make_setup_screen.py
static const int kMaxNets = 6;
static const uint32_t kQuickJoinMs = 8000;    // the network that worked last time
static const uint32_t kJoinMs = 15000;        // any other network that is in range
static const uint32_t kLastResortMs = 20000;  // the built-in network when nothing is visible
static const uint32_t kSetupIdleMs = 10UL * 60UL * 1000UL;

struct SavedNet {
  char ssid[33];
  char pass[65];
};

static SavedNet nets[kMaxNets];
static int netCount = 0;
static bool loaded = false;

// ------------------------------------------------------------ saved networks

static void load() {
  if (loaded) return;
  loaded = true;
  Preferences p;
  p.begin("wifi", true);
  size_t len = p.getBytesLength("nets");
  if (len > 0 && len <= sizeof(nets) && len % sizeof(SavedNet) == 0) {
    p.getBytes("nets", nets, len);
    netCount = len / sizeof(SavedNet);
    for (int i = 0; i < netCount; i++) {
      nets[i].ssid[32] = 0;
      nets[i].pass[64] = 0;
    }
  }
  p.end();
}

static void save() {
  Preferences p;
  p.begin("wifi", false);
  if (netCount > 0) p.putBytes("nets", nets, netCount * sizeof(SavedNet));
  else p.remove("nets");
  p.end();
}

static int find(const char *ssid) {
  for (int i = 0; i < netCount; i++) {
    if (strcmp(nets[i].ssid, ssid) == 0) return i;
  }
  return -1;
}

static void forget(const char *ssid) {
  int i = find(ssid);
  if (i < 0) return;
  for (; i < netCount - 1; i++) nets[i] = nets[i + 1];
  netCount--;
}

// Newest last. When full, the oldest gives way.
static void remember(const char *ssid, const char *pass) {
  if (!ssid[0] || strlen(ssid) > 32 || strlen(pass) > 64) return;
  forget(ssid);
  if (netCount == kMaxNets) forget(nets[0].ssid);
  strlcpy(nets[netCount].ssid, ssid, sizeof(nets[0].ssid));
  strlcpy(nets[netCount].pass, pass, sizeof(nets[0].pass));
  netCount++;
}

static String lastGood() {
  Preferences p;
  p.begin("wifi", true);
  String s = p.getString("last", "");
  p.end();
  return s;
}

static void setLastGood(const char *ssid) {
  if (lastGood() == ssid) return;   // flash wears: only write a change
  Preferences p;
  p.begin("wifi", false);
  p.putString("last", ssid);
  p.end();
}

uint32_t netRev() {
  Preferences p;
  p.begin("wifi", true);
  uint32_t rev = p.getUInt("rev", 0);
  p.end();
  return rev;
}

void netSetRev(uint32_t rev) {
  Preferences p;
  p.begin("wifi", false);
  p.putUInt("rev", rev);
  p.end();
}

// ------------------------------------------------------------------ joining

static const char *passFor(const char *ssid) {
  int i = find(ssid);
  if (i >= 0) return nets[i].pass;
  if (strcmp(ssid, WIFI_SSID) == 0) return WIFI_PASSWORD;
  return nullptr;
}

// Stops whatever the radio was doing. A join that timed out leaves the radio
// still "connecting", and in that state a scan fails, the next join is refused
// and a hotspot never shows up on a phone. Turning the radio off and on again
// is the only reset that is reliable.
static void radioIdle(wifi_mode_t mode) {
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(true);
  delay(100);
  WiFi.mode(WIFI_OFF);
  delay(100);
  WiFi.mode(mode);
  delay(100);
}

static bool join(const char *ssid, const char *pass, uint32_t timeoutMs) {
  Serial.printf("Joining '%s'\n", ssid);
  WiFi.disconnect();
  if (pass && pass[0]) WiFi.begin(ssid, pass);
  else WiFi.begin(ssid);
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - start > timeoutMs) {
      radioIdle(WIFI_STA);
      return false;
    }
    delay(100);
  }
  setLastGood(ssid);
  return true;
}

bool netConnect() {
  load();
  WiFi.mode(WIFI_STA);

  // Nearly every wake is in the same house as the last one: try that first,
  // without spending battery on a scan.
  String last = lastGood();
  if (last.length() == 0) last = WIFI_SSID;
  const char *lastPass = passFor(last.c_str());
  if (lastPass && join(last.c_str(), lastPass, kQuickJoinMs)) return true;

  // Otherwise look around and try each known network that is in range,
  // strongest first (scan results come sorted by signal).
  int found = WiFi.scanNetworks();
  Serial.printf("Scan found %d networks\n", found);
  bool sawKnown = false;
  String tried[kMaxNets + 1];
  int triedCount = 0;
  for (int i = 0; i < found; i++) {
    String ssid = WiFi.SSID(i);
    const char *pass = passFor(ssid.c_str());
    if (!pass) continue;
    bool again = false;
    for (int t = 0; t < triedCount; t++) again = again || tried[t] == ssid;
    if (again) continue;
    if (triedCount <= kMaxNets) tried[triedCount++] = ssid;
    sawKnown = true;
    if (join(ssid.c_str(), pass, kJoinMs)) {
      WiFi.scanDelete();
      return true;
    }
  }
  WiFi.scanDelete();

  // A hidden network never shows in a scan: give the built-in one a last try.
  if (!sawKnown && join(WIFI_SSID, WIFI_PASSWORD, kLastResortMs)) return true;
  return false;
}

// --------------------------------------------------------- server's changes

static int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// Decodes hex into out (NUL terminated). False if it is malformed or too long.
static bool unhex(const char *in, size_t inLen, char *out, size_t outSize) {
  if (inLen % 2 != 0 || inLen / 2 >= outSize) return false;
  for (size_t i = 0; i < inLen; i += 2) {
    int hi = hexValue(in[i]), lo = hexValue(in[i + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i / 2] = (char)(hi * 16 + lo);
  }
  out[inLen / 2] = 0;
  return true;
}

void netApplyChanges(const char *text) {
  load();
  bool changed = false;
  const char *line = text;
  while (*line) {
    const char *end = strchr(line, '\n');
    size_t len = end ? (size_t)(end - line) : strlen(line);
    if (len >= 3 && line[1] == ' ' && (line[0] == 'A' || line[0] == 'D')) {
      const char *name = line + 2;
      const char *space = (const char *)memchr(name, ' ', len - 2);
      size_t nameLen = space ? (size_t)(space - name) : len - 2;
      char ssid[33], pass[65] = "";
      bool ok = unhex(name, nameLen, ssid, sizeof(ssid));
      if (ok && line[0] == 'A' && space) {
        const char *p = space + 1;
        size_t pLen = len - (size_t)(p - line);
        if (!(pLen == 1 && p[0] == '-')) ok = unhex(p, pLen, pass, sizeof(pass));
      }
      if (ok && line[0] == 'A') {
        remember(ssid, pass);
        changed = true;
      } else if (ok) {
        forget(ssid);
        changed = true;
      }
    }
    if (!end) break;
    line = end + 1;
  }
  if (changed) save();
  Serial.printf("Wi-Fi list applied, %d saved\n", netCount);
}

// ----------------------------------------------------------- setup screen

// Turns the 1-bit picture (as the viewer sees it) into the panel's own layout.
// The same mapping as pack() in server/public/epd.js.
static void drawSetupScreen(uint8_t *frame, bool portrait, bool flip) {
  const uint8_t *src = portrait ? kSetupPortrait : kSetupLandscape;
  const int width = portrait ? EPD_HEIGHT : EPD_WIDTH;
  const int height = portrait ? EPD_WIDTH : EPD_HEIGHT;
  const int rowBytes = width / 8;
  memset(frame, 0x11, EPD_FRAME_BYTES);   // all white
  for (int y = 0; y < height; y++) {
    for (int x = 0; x < width; x++) {
      if (!(pgm_read_byte(src + y * rowBytes + (x >> 3)) & (0x80 >> (x & 7)))) continue;
      int vx = flip ? width - 1 - x : x;
      int vy = flip ? height - 1 - y : y;
      int px, py;
      if (portrait) {
        px = vy;
        py = EPD_HEIGHT - 1 - vx;
      } else {
        px = EPD_WIDTH - 1 - vx;
        py = EPD_HEIGHT - 1 - vy;
      }
      uint8_t *at = frame + py * (EPD_WIDTH / 2) + (px >> 1);
      *at &= (px & 1) ? 0xF0 : 0x0F;      // black is ink code 0
    }
  }
}

// -------------------------------------------------------------- setup page

static WebServer *web = nullptr;
static DNSServer dns;
static String seen[20];
static int seenCount = 0;
static String notice;          // shown at the top of the page
static String wantSsid, wantPass;
static bool wantJoin = false;
static uint32_t lastActivity = 0;

static String esc(const String &s) {
  String out;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else if (c == '\'') out += "&#39;";
    else out += c;
  }
  return out;
}

static void lookAround() {
  seenCount = 0;
  int found = WiFi.scanNetworks();
  for (int i = 0; i < found && seenCount < 20; i++) {
    String ssid = WiFi.SSID(i);
    if (ssid.length() == 0) continue;
    bool dup = false;
    for (int j = 0; j < seenCount; j++) dup = dup || seen[j] == ssid;
    if (!dup) seen[seenCount++] = ssid;
  }
  WiFi.scanDelete();
}

static void sendPage() {
  lastActivity = millis();
  String h;
  h.reserve(4096);
  h += F("<!doctype html><html lang=en><meta charset=utf-8>"
         "<meta name=viewport content='width=device-width,initial-scale=1'>"
         "<title>Photoframe Wi-Fi</title><style>"
         "body{font:17px -apple-system,system-ui,sans-serif;margin:0;padding:20px;max-width:30em;color:#111;background:#f4f4f2}"
         "h1{font-size:1.5em}label{display:block;margin:14px 0 4px;font-weight:600}"
         "select,input{font:inherit;width:100%;box-sizing:border-box;padding:10px;border:1px solid #999;border-radius:8px;background:#fff}"
         "button{font:inherit;padding:10px 16px;border:0;border-radius:8px;background:#1d5fd0;color:#fff;margin-top:18px}"
         "button.plain{background:#ddd;color:#111;margin:0;padding:6px 12px}"
         ".note{background:#fff3c4;padding:10px;border-radius:8px}"
         "li{display:flex;justify-content:space-between;align-items:center;margin:8px 0}ul{padding:0}"
         "small{color:#555}</style><h1>Photoframe Wi-Fi</h1>");
  if (notice.length()) h += "<p class=note>" + esc(notice) + "</p>";
  h += F("<form method=post action=/save><label for=s>Network</label><select id=s name=ssid>");
  for (int i = 0; i < seenCount; i++) h += "<option>" + esc(seen[i]) + "</option>";
  h += F("<option value=''>Other (type the name below)</option></select>"
         "<label for=o>Network name, if it is not in the list</label>"
         "<input id=o name=other maxlength=32 autocapitalize=none autocorrect=off spellcheck=false>"
         "<label for=p>Password</label>"
         "<input id=p name=pass maxlength=63 autocapitalize=none autocorrect=off spellcheck=false autocomplete=off>"
         "<small>Leave the password empty for an open network.</small><br>"
         "<button>Connect the frame</button></form>"
         "<p><a href='/?look=1'>Look for networks again</a></p>");
  if (netCount > 0) {
    h += F("<h2>Remembered networks</h2><ul>");
    for (int i = 0; i < netCount; i++) {
      h += "<li><span>" + esc(nets[i].ssid) + "</span><form method=post action=/forget>"
           "<input type=hidden name=ssid value=\"" + esc(nets[i].ssid) + "\">"
           "<button class=plain>Forget</button></form></li>";
    }
    h += F("</ul>");
  }
  h += F("</html>");
  web->sendHeader("Cache-Control", "no-store");
  web->send(200, "text/html; charset=utf-8", h);
}

static void handleRoot() {
  if (web->hasArg("look")) lookAround();
  sendPage();
}

static void handleSave() {
  lastActivity = millis();
  String ssid = web->arg("ssid");
  if (ssid.length() == 0) ssid = web->arg("other");
  ssid.trim();
  String pass = web->arg("pass");
  if (ssid.length() == 0 || ssid.length() > 32) {
    notice = "Choose a network, or type its name.";
    sendPage();
    return;
  }
  if (pass.length() != 0 && (pass.length() < 8 || pass.length() > 63)) {
    notice = "A Wi-Fi password is 8 to 63 characters.";
    sendPage();
    return;
  }
  wantSsid = ssid;
  wantPass = pass;
  wantJoin = true;
  web->sendHeader("Cache-Control", "no-store");
  web->send(200, "text/html; charset=utf-8",
            "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
            "<body style='font:17px -apple-system,system-ui,sans-serif;padding:20px'>"
            "<h1>Trying " + esc(ssid) + "</h1>"
            "<p>This setup network now switches off while the frame tries to join.</p>"
            "<p>If it works, the frame shows a picture within a minute.</p>"
            "<p>If the password was wrong, \"" + String(kSetupAp) + "\" comes back in about 20 seconds. "
            "Join it again to retry.</p>");
}

static void handleForget() {
  lastActivity = millis();
  String ssid = web->arg("ssid");
  forget(ssid.c_str());
  save();
  notice = "Forgot " + ssid + ".";
  web->sendHeader("Location", "/");
  web->send(303, "text/plain", "");
}

// Phones probe odd addresses to decide whether to pop up a sign-in page.
static void handleOther() {
  web->sendHeader("Location", String("http://") + WiFi.softAPIP().toString() + "/");
  web->send(302, "text/plain", "");
}

static void startHotspot() {
  radioIdle(WIFI_AP_STA);
  bool up = WiFi.softAP(kSetupAp, nullptr, 1);
  delay(200);
  Serial.printf("Hotspot %s at %s\n", up ? "up" : "FAILED", WiFi.softAPIP().toString().c_str());
  dns.start(53, "*", WiFi.softAPIP());
  web->begin();
}

static void stopHotspot() {
  web->stop();
  dns.stop();
  WiFi.softAPdisconnect(true);
}

static bool anyButtonDown() {
  return digitalRead(PIN_BTN_BOOT) == LOW || digitalRead(PIN_BTN_KEY) == LOW;
}

bool netSetupMode(uint8_t *frame, const String &orientation) {
  load();
  Serial.println("Wi-Fi setup mode");
  radioIdle(WIFI_STA);
  lookAround();
  Serial.printf("Setup sees %d networks\n", seenCount);

  WebServer server(80);
  web = &server;
  server.on("/", HTTP_GET, handleRoot);
  server.on("/save", HTTP_POST, handleSave);
  server.on("/forget", HTTP_POST, handleForget);
  server.onNotFound(handleOther);
  startHotspot();

  // The hotspot is up first, so it is ready by the time the screen has drawn.
  drawSetupScreen(frame, orientation.startsWith("portrait"), orientation.endsWith("-flip"));
  if (epdShow(frame, EPD_FRAME_BYTES)) epdSleep();

  while (anyButtonDown()) delay(20);    // the press that woke the frame
  lastActivity = millis();
  bool joined = false;

  while (millis() - lastActivity < kSetupIdleMs) {
    dns.processNextRequest();
    server.handleClient();
    digitalWrite(PIN_LED_GREEN, (millis() / 500) % 2 ? LOW : HIGH);   // slow blink
    if (anyButtonDown()) break;         // a button press leaves setup

    if (wantJoin) {
      wantJoin = false;
      uint32_t until = millis() + 1000;  // let the "Trying" page reach the phone
      while (millis() < until) {
        server.handleClient();
        delay(5);
      }
      stopHotspot();
      radioIdle(WIFI_STA);
      if (join(wantSsid.c_str(), wantPass.c_str(), kLastResortMs)) {
        remember(wantSsid.c_str(), wantPass.c_str());
        save();
        joined = true;
        break;
      }
      notice = "Could not join " + wantSsid + ". Check the password and try again.";
      startHotspot();
      lastActivity = millis();
    }
    delay(2);
  }

  if (!joined) stopHotspot();
  web = nullptr;
  return joined;
}
