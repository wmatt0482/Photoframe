// Photoframe firmware for the Waveshare ESP32-S3-PhotoPainter.
//
// Each wake: join WiFi, ask the server whether there is a new picture, paint
// it if there is, then go back to deep sleep for as long as the server says.
// Pressing BOOT or KEY wakes the frame early and asks for the next picture.
// If no known WiFi is in range after a button press or power-on, the frame
// shows a setup screen and becomes a hotspot (see net.h).

#include <Arduino.h>
#include <WiFi.h>
#include <Wire.h>
#include <Preferences.h>
#include <esp_http_client.h>
#include <esp_crt_bundle.h>
#include <esp_sleep.h>
#include <driver/rtc_io.h>

#define XPOWERS_CHIP_AXP2101
#include <XPowersLib.h>

#include "board.h"
#include "config.h"
#include "epd.h"
#include "net.h"

#define FW_VERSION "5"

static const uint32_t kHttpTimeoutMs   = 20000;
static const uint32_t kDefaultSleepSec = 30 * 60;
static const uint32_t kMinSleepSec     = 30;   // the server asks for this on wall power
static const uint32_t kMaxSleepSec     = 24 * 60 * 60;
static const uint32_t kRetryBaseSec    = 15 * 60;
static const uint32_t kRetryMaxSec     = 6 * 60 * 60;

// Survives deep sleep, resets on power loss. Drives the retry backoff.
RTC_DATA_ATTR static uint8_t failCount = 0;

static XPowersPMU pmu;
static bool pmuOk = false;
static Preferences prefs;

struct FetchResult {
  int status = 0;              // HTTP status, or 0 if the request never completed
  size_t received = 0;
  uint32_t sleepSec = 0;
  char photoId[40] = {0};
  uint32_t wifiRev = 0;        // the server's Wi-Fi list revision, 0 if it has none
  char orientation[24] = {0};  // "landscape", "portrait", with "-flip"
};
static FetchResult fetched;

static void led(int pin, bool on) { digitalWrite(pin, on ? LOW : HIGH); }

static void setupPmu() {
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  pmuOk = pmu.begin(Wire, AXP2101_ADDR, PIN_I2C_SDA, PIN_I2C_SCL);
  if (!pmuOk) {
    Serial.println("PMU not found; continuing without battery data");
    return;
  }
  // Same rail and charger setup as Waveshare's firmware.
  pmu.setVbusCurrentLimit(XPOWERS_AXP2101_VBUS_CUR_LIM_2000MA);
  if (pmu.getDC1Voltage() != 3300) pmu.setDC1Voltage(3300);
  if (pmu.getALDO1Voltage() != 3300) pmu.setALDO1Voltage(3300);
  if (pmu.getALDO2Voltage() != 3300) pmu.setALDO2Voltage(3300);
  if (pmu.getALDO3Voltage() != 3300) pmu.setALDO3Voltage(3300);
  if (pmu.getALDO4Voltage() != 3300) pmu.setALDO4Voltage(3300);
  pmu.setPrechargeCurr(XPOWERS_AXP2101_PRECHARGE_50MA);
  pmu.setChargerConstantCurr(XPOWERS_AXP2101_CHG_CUR_500MA);
  pmu.setChargerTerminationCurr(XPOWERS_AXP2101_CHG_ITERM_25MA);
  pmu.enableBattDetection();
  pmu.enableBattVoltageMeasure();
}

static esp_err_t onHttpEvent(esp_http_client_event_t *evt) {
  if (evt->event_id != HTTP_EVENT_ON_HEADER) return ESP_OK;
  if (strcasecmp(evt->header_key, "X-Sleep-Seconds") == 0) {
    fetched.sleepSec = strtoul(evt->header_value, nullptr, 10);
  } else if (strcasecmp(evt->header_key, "X-Photo-Id") == 0) {
    strlcpy(fetched.photoId, evt->header_value, sizeof(fetched.photoId));
  } else if (strcasecmp(evt->header_key, "X-Wifi-Rev") == 0) {
    fetched.wifiRev = strtoul(evt->header_value, nullptr, 10);
  } else if (strcasecmp(evt->header_key, "X-Orientation") == 0) {
    strlcpy(fetched.orientation, evt->header_value, sizeof(fetched.orientation));
  }
  return ESP_OK;
}

// Percent-encodes a network name for the check-in URL.
static void urlEncode(const String &in, char *out, size_t outSize) {
  static const char *digits = "0123456789ABCDEF";
  size_t o = 0;
  for (size_t i = 0; i < in.length() && o + 4 < outSize; i++) {
    uint8_t c = (uint8_t)in[i];
    if (isalnum(c) || c == '-' || c == '_' || c == '.') {
      out[o++] = (char)c;
    } else {
      out[o++] = '%';
      out[o++] = digits[c >> 4];
      out[o++] = digits[c & 15];
    }
  }
  out[o] = 0;
}

// Collects the Wi-Fi networks added in the phone app. The reply's X-Wifi-Rev
// header says which revision the list is; that is saved once it is applied.
static void fetchWifiList() {
  static char body[2048];
  fetched.wifiRev = 0;
  esp_http_client_config_t cfg = {};
  cfg.url = SERVER_URL "/api/frame/wifi";
  cfg.timeout_ms = kHttpTimeoutMs;
  cfg.event_handler = onHttpEvent;
  cfg.crt_bundle_attach = esp_crt_bundle_attach;
  esp_http_client_handle_t client = esp_http_client_init(&cfg);
  if (!client) return;
  esp_http_client_set_header(client, "Authorization", "Bearer " FRAME_TOKEN);
  size_t got = 0;
  bool ok = false;
  if (esp_http_client_open(client, 0) == ESP_OK && esp_http_client_fetch_headers(client) >= 0 &&
      esp_http_client_get_status_code(client) == 200) {
    while (got < sizeof(body) - 1) {
      int n = esp_http_client_read(client, body + got, sizeof(body) - 1 - got);
      if (n <= 0) break;
      got += n;
    }
    ok = esp_http_client_is_complete_data_received(client);
  }
  esp_http_client_close(client);
  esp_http_client_cleanup(client);
  if (!ok || fetched.wifiRev == 0) {
    Serial.println("Wi-Fi list download failed; will retry next wake");
    return;
  }
  body[got] = 0;
  netApplyChanges(body);
  netSetRev(fetched.wifiRev);
}

// Asks the server for the next frame. On HTTP 200 the body is read into
// `frame`, which must hold EPD_FRAME_BYTES.
static void fetchFrame(const String &have, bool advance, uint8_t *frame) {
  fetched = FetchResult();

  // bat: is a battery connected. chg: 0 not charging, 1 charging, 2 full.
  bool battery = pmuOk && pmu.isBatteryConnect();
  int charge = 0;
  if (battery && pmu.isVbusIn()) {
    if (pmu.isCharging()) charge = 1;
    else if (pmu.getChargerStatus() == XPOWERS_AXP2101_CHG_DONE_STATE) charge = 2;
  }

  char net[100];
  urlEncode(WiFi.SSID(), net, sizeof(net));
  char url[520];
  snprintf(url, sizeof(url),
           "%s/api/frame/next?have=%s&advance=%d&mv=%d&pct=%d&usb=%d&bat=%d&chg=%d&rssi=%d&fw=%s&wr=%lu&net=%s",
           SERVER_URL, have.c_str(), advance ? 1 : 0,
           pmuOk ? (int)pmu.getBattVoltage() : 0,
           pmuOk ? (int)pmu.getBatteryPercent() : -1,
           pmuOk && pmu.isVbusIn() ? 1 : 0,
           battery ? 1 : 0, charge,
           (int)WiFi.RSSI(), FW_VERSION, (unsigned long)netRev(), net);

  esp_http_client_config_t cfg = {};
  cfg.url = url;
  cfg.timeout_ms = kHttpTimeoutMs;
  cfg.event_handler = onHttpEvent;
  cfg.crt_bundle_attach = esp_crt_bundle_attach;
  cfg.buffer_size = 4096;

  esp_http_client_handle_t client = esp_http_client_init(&cfg);
  if (!client) return;
  esp_http_client_set_header(client, "Authorization", "Bearer " FRAME_TOKEN);

  if (esp_http_client_open(client, 0) == ESP_OK &&
      esp_http_client_fetch_headers(client) >= 0) {
    fetched.status = esp_http_client_get_status_code(client);
    if (fetched.status == 200) {
      while (fetched.received < EPD_FRAME_BYTES) {
        int n = esp_http_client_read(client, (char *)frame + fetched.received,
                                     EPD_FRAME_BYTES - fetched.received);
        if (n <= 0) break;
        fetched.received += n;
      }
    }
  }
  esp_http_client_close(client);
  esp_http_client_cleanup(client);
}

static void sleepFor(uint32_t seconds) {
  seconds = constrain(seconds, kMinSleepSec, kMaxSleepSec);
  Serial.printf("Sleeping %lu s\n", (unsigned long)seconds);
  Serial.flush();
  // The USB serial port drops the moment deep sleep starts, and flush() alone
  // does not wait for the host to collect the last lines.
  delay(100);

  led(PIN_LED_RED, false);
  led(PIN_LED_GREEN, false);
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);

  // A button still held down would wake the frame again immediately.
  while (digitalRead(PIN_BTN_BOOT) == LOW || digitalRead(PIN_BTN_KEY) == LOW) delay(50);

  const uint64_t buttons = (1ULL << PIN_BTN_BOOT) | (1ULL << PIN_BTN_KEY);
  esp_sleep_pd_config(ESP_PD_DOMAIN_RTC_PERIPH, ESP_PD_OPTION_ON);
  rtc_gpio_pulldown_dis((gpio_num_t)PIN_BTN_BOOT);
  rtc_gpio_pullup_en((gpio_num_t)PIN_BTN_BOOT);
  rtc_gpio_pulldown_dis((gpio_num_t)PIN_BTN_KEY);
  rtc_gpio_pullup_en((gpio_num_t)PIN_BTN_KEY);
  esp_sleep_enable_ext1_wakeup_io(buttons, ESP_EXT1_WAKEUP_ANY_LOW);
  esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);
  esp_deep_sleep_start();
}

static void sleepAfterFailure(const char *why) {
  Serial.printf("Failed: %s\n", why);
  uint32_t wait = kRetryBaseSec;
  for (uint8_t i = 0; i < failCount && wait < kRetryMaxSec; i++) wait *= 2;
  if (failCount < 10) failCount++;
  sleepFor(min(wait, kRetryMaxSec));
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_BTN_BOOT, INPUT_PULLUP);
  pinMode(PIN_BTN_KEY, INPUT_PULLUP);
  led(PIN_LED_RED, false);
  led(PIN_LED_GREEN, true);

  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  bool buttonWake = cause == ESP_SLEEP_WAKEUP_EXT1;
  bool timerWake = cause == ESP_SLEEP_WAKEUP_TIMER;
  Serial.printf("\nPhotoframe fw %s, wake: %s\n", FW_VERSION,
                buttonWake ? "button" : timerWake ? "timer" : "power");

  setupPmu();
  epdBegin();

  prefs.begin("frame", false);
  String have = prefs.getString("have", "");

  uint8_t *frame = (uint8_t *)ps_malloc(EPD_FRAME_BYTES);
  if (!frame) sleepAfterFailure("no memory for frame buffer");

  // Holding the button for four seconds asks for Wi-Fi setup even when a known
  // network is in range, for adding or forgetting networks by hand.
  bool forceSetup = false;
  if (buttonWake) {
    uint32_t held = millis();
    while ((digitalRead(PIN_BTN_BOOT) == LOW || digitalRead(PIN_BTN_KEY) == LOW) && millis() - held < 4000) delay(20);
    forceSetup = millis() - held >= 4000;
    if (forceSetup) led(PIN_LED_RED, true);   // "you can let go now"
  }

  if (forceSetup || !netConnect()) {
    // On a timer wake, a missing network is most likely a passing outage:
    // keep the picture and try again later. Someone pressing a button or
    // plugging the frame in is there to help, so offer Wi-Fi setup.
    if (timerWake) sleepAfterFailure("WiFi did not connect");
    prefs.putString("have", "");   // the setup screen replaces the picture
    bool joined = netSetupMode(frame, prefs.getString("orient", "landscape"));
    led(PIN_LED_RED, false);
    if (joined || forceSetup) {
      // Start again from the top: join normally and fetch the picture.
      Serial.println("Leaving Wi-Fi setup; restarting");
      Serial.flush();
      delay(100);
      ESP.restart();
    }
    sleepAfterFailure("WiFi setup was not finished");
  }

  fetchFrame(have, buttonWake, frame);
  FetchResult result = fetched;   // the Wi-Fi list download reuses `fetched`
  if (result.orientation[0] && prefs.getString("orient", "") != result.orientation) {
    prefs.putString("orient", result.orientation);
  }
  if (result.wifiRev != 0 && result.wifiRev != netRev()) fetchWifiList();
  fetched = result;
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  Serial.printf("HTTP %d, %u bytes, photo '%s'\n", fetched.status, (unsigned)fetched.received, fetched.photoId);

  uint32_t sleepSec = fetched.sleepSec ? fetched.sleepSec : kDefaultSleepSec;

  if (fetched.status == 200) {
    if (fetched.received != EPD_FRAME_BYTES) sleepAfterFailure("short download");
    if (!epdShow(frame, EPD_FRAME_BYTES)) {
      led(PIN_LED_RED, true);
      delay(2000);
      sleepAfterFailure("display did not respond");
    }
    epdSleep();
    prefs.putString("have", fetched.photoId);
  } else if (fetched.status != 304 && fetched.status != 204) {
    // 304: already showing the right picture. 204: nothing uploaded yet.
    sleepAfterFailure("server request failed");
  }

  failCount = 0;
  sleepFor(sleepSec);
}

void loop() {}
