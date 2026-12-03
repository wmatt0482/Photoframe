# Photoframe

Replacement software for the Waveshare ESP32-S3-PhotoPainter (7.3" Spectra 6 colour e-paper frame). Add a picture from your phone and it shows up on the frame.

- `server/` is a small Cloudflare Worker that serves a phone-friendly upload page. It stores pictures and decides what the frame shows next.
- `firmware/` replaces the stock firmware. The frame wakes on a timer, asks the server for a picture, paints it, and goes back to sleep.

## How it works

```
phone browser                      Cloudflare Worker + D1            frame (ESP32-S3)
-------------                      ----------------------            ----------------
crop, dither to 6 inks,   POST     store 192,000-byte frame   GET    wake, join WiFi,
pack for the panel      -------->  and a small preview      <------  paint, deep sleep
```

The browser does all the image work: cropping, dithering to the panel's six inks, and packing into the exact bytes the panel wants. The frame never decodes an image; it streams 192,000 bytes straight to the display. That keeps the firmware small and the time awake short.

The frame cannot be pushed to while it sleeps. A new picture appears at the next check-in (every 30 minutes by default), or right away if you press the BOOT or KEY button on the frame.

## Set up the server

You need a free Cloudflare account and Node.js 20 or newer.

```bash
cd server
npm install
npx wrangler login
npx wrangler d1 create photoframe
```

Copy the `database_id` that command prints into `wrangler.toml`, then:

```bash
npm run migrate
npx wrangler secret put UPLOAD_PASSWORD
npx wrangler secret put FRAME_TOKEN
npm run deploy
```

`UPLOAD_PASSWORD` is the owner's password: you type it into the web page or the app, and only it can add, revoke or reissue people's invite codes (see "People and invite codes"). Everyone else gets their own invite code instead of this password. `FRAME_TOKEN` is what the frame sends; make it long and random, for example with `openssl rand -hex 24`. Both must be at least 8 characters. The server refuses all requests until both are set.

Open the URL that `deploy` prints, sign in, and add a photo. On a phone, use "Add to Home Screen" to get an app icon.

## Flash the frame

You need [PlatformIO](https://platformio.org/install/cli) and a USB-C cable.

```bash
cd firmware
cp src/config.example.h src/config.h
```

Edit `src/config.h` with your WiFi name and password, the server URL, and the same `FRAME_TOKEN`. Then plug in the frame and run:

```bash
pio run -t upload
pio device monitor
```

If the upload cannot find the board, hold BOOT, tap the power/reset button, release BOOT, and try again.

The frame only supports 2.4 GHz WiFi.

To go back to the stock firmware, flash the image in Waveshare's repository (`03_Firmware/`) following [their wiki](https://www.waveshare.com/wiki/ESP32-S3-PhotoPainter).

## Using it

| Action | Result |
| --- | --- |
| Add a photo | Shown at the frame's next check-in, ahead of the regular rotation |
| Tap a photo, "Show next" | Jumps the queue |
| Press BOOT or KEY on the frame | Checks in now and moves to the next picture |
| Settings, "Check for new photos" | How often the frame wakes. More often costs battery |
| Settings, "Change picture when nothing is new" | Rotation through the library |
| Settings, orientation and flip | Applies to photos added afterwards |

If pictures come out upside down, tick "flip them" in Settings and re-add the photo.

Each photo shows who added it (a person's name, or "Owner"). Photos added before invite codes existed show nothing.

## People and invite codes

Instead of sharing the owner password, give each person their own invite code. They type it into the same "Password or invite code" field on the web page or in the iPhone app (case, spaces and dashes do not matter). There are no accounts, emails or sign-ups.

Sign in with the owner password, then:

| To | Web page | iPhone app |
| --- | --- | --- |
| Add a person | People, type a name, "Create invite code" | People (the two-person icon), type a name, "Create Invite Code" |
| Revoke a person | People, "Revoke" next to them | People, tap them, "Revoke" |
| Reset a lost code (reissue) | People, "New code" next to them | People, tap them, "New Code" |

A new code looks like `4A8V-Z9C7-ZBVQ` and is shown **once**, with Copy (and Share in the app). The server keeps only a SHA-256 hash of it, so nobody, including the owner, can look it up later; if it is lost, issue a new one. Revoking stops the code at once (anyone signed in with it is signed out at their next request). "New code" gives the same person a new code and the old one stops working; on a revoked person it also lets them back in. People are never deleted, so their names stay on the photos they added.

What a person with a code can do: everything the web page and app do (library, add, "Show next", delete any photo, settings). Only the owner sees and uses People.

The People list shows when each code was last used (to the nearest hour).

## Sign-in limit

Ten failed sign-ins (wrong password or code) from one IP address within 15 minutes lock that IP out for 15 minutes. While locked out, every request from that IP gets "Too many attempts. Try again in N minutes." (HTTP 429 with `Retry-After`), even with a correct password, so guessing cannot continue. Other IPs are not affected.

- Phones on the same home Wi-Fi usually share one public IP, so someone mistyping ten times locks out the whole household's web page and app for up to 15 minutes. Wait it out; there is no override.
- The frame is never affected: its endpoint is not part of the limit, so it keeps working even when its home IP is locked out.
- A correct sign-in does not reset the count, so someone with a valid code cannot use it to keep guessing the owner password.

## Test without the hardware

```bash
cd server
cp .dev.vars.example .dev.vars
npm run migrate:local
npm run dev
```

In another terminal:

```bash
npm test
node test/api.integration.mjs http://127.0.0.1:8787 dev-password dev-frame-token
node tools/fake-frame.mjs http://127.0.0.1:8787 dev-frame-token --out frame.png
```

`fake-frame.mjs` makes the same request the firmware makes and saves what the panel would show as a PNG.

`npm test` runs the unit tests, including the Worker's sign-in, invite code and sign-in-limit tests against an in-memory database. The integration script sends a made-up `CF-Connecting-IP` header with each request (local dev honours it; Cloudflare replaces it) so its deliberate failed sign-ins do not lock out your browser or the simulator. Without that header, local requests all count as `127.0.0.1`. If you lock yourself out locally, clear the counts with `npx wrangler d1 execute photoframe --local --command "DELETE FROM auth_failures"`.

## iPhone app

`ios/` holds a native SwiftUI app that does what the web page does, through the same API and the same sign-in (owner password or invite code): sign in, library grid, add a photo, crop, contrast and colour, a preview in the six inks, send, "Show next", delete, settings and frame status. It needs Xcode 16 or newer and iOS 17 or newer, and has no third-party packages.

Open `ios/Photoframe.xcodeproj`, pick an iPhone simulator, and press Run. From the command line:

```bash
cd ios
xcodebuild -project Photoframe.xcodeproj -scheme Photoframe \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' -derivedDataPath build/DerivedData build
```

To run it on your own iPhone, see "Signing for a real iPhone" below (signing is automatic with the owner's team set in the project).

### Send from the Photos app (share sheet)

The app includes a share extension, `PhotoframeShare`. Sign in to the app once first. Then, in Photos (or any app that shares a single picture), tap Share and choose **Photoframe**. It shows the picture cropped to the frame's current orientation in the six inks; drag to move and pinch to zoom, then tap **Send to frame**. It uses the app's defaults (contrast 1.15, colour 1.3) and the frame's flip setting, shows progress, and closes itself after "Sent". If sending fails it says why and offers Try Again or Cancel. If you have not signed in to the app, it says "Open Photoframe and sign in first" and does nothing else.

It is offered only for exactly one image (not several, not video, not web pages). The picture is read with ImageIO as a thumbnail no larger than 2400 pixels on the long side, so large HEIC photos stay well inside the share-extension memory limit.

How the extension gets the sign-in: the app and the extension both belong to the app group `group.com.matthuber.photoframe` (`ios/Config/*.entitlements`), and the Keychain items for the server address and password are stored with that app group as their access group. A sign-in saved by an earlier build of the app is moved into the shared group the next time the app opens, so nobody has to sign in again, but the app must be opened once after updating before the share sheet can see the sign-in.

Code layout: `ios/PhotoframeShare/` is the extension (loader, model, view). `ios/PhotoframeKit/` (API, Keychain, image pipeline) and `ios/PhotoframeUI/` (the crop view and its model, shared with the app's editor) are compiled into both the app and the extension; there is one copy of each file. `epd.js` is bundled into both from `server/public/epd.js`.

### Signing for a real iPhone

The simulator needs nothing. A real iPhone needs an Apple developer team, because app groups are a signed entitlement. The project has `DEVELOPMENT_TEAM = KA89MUNABZ` set on every target; to build it under a different account, change that value and the bundle ids, then:

1. In Xcode, select the project, and for **both** the `Photoframe` and `PhotoframeShare` targets choose your team under Signing & Capabilities (or set `DEVELOPMENT_TEAM` for both in the project's build settings). Leave signing automatic.
2. Check that both targets show the **App Groups** capability with `group.com.matthuber.photoframe` ticked. With automatic signing Xcode registers the group and the two bundle ids (`com.matthuber.photoframe`, `com.matthuber.photoframe.share`) for you. App group ids are unique across all Apple developers; if Xcode says the group is taken, pick another id and change it in both `.entitlements` files and in `KeychainStore.sharedAccessGroup` (`ios/PhotoframeKit/KeychainStore.swift`).
3. App Groups need a paid Apple Developer Program team; a free personal team cannot sign this entitlement.

No team-prefixed `keychain-access-groups` entitlement is needed: iOS accepts an app group as a Keychain access group.

How it relates to the web page:

- **Same image code.** The app bundles `server/public/epd.js` at build time (the Xcode project references the file; there is no copy) and runs it in JavaScriptCore, so dithering and packing are the web page's own code. A unit test checks the output is byte-identical to Node running the same file. After changing `epd.js`, run `node ios/tools/make-epd-fixture.mjs` to refresh the expected hashes, then run the tests.
- **Same API and sign-in.** The server address and the password or invite code are kept in the Keychain. The share extension uses whichever one the app saved. The address defaults to the production Worker and can be changed on the sign-in screen.
- **Cropping differs slightly.** The crop is drawn with CoreGraphics instead of a browser canvas, so resampling can differ by a level or so per pixel. Everything after the crop matches.

Layout: `ios/Photoframe/` is the SwiftUI app. `ios/PhotoframeKit/` holds the API client, Keychain store and image pipeline with no SwiftUI dependency. `ios/PhotoframeUI/` holds the crop view shared by the app and the share extension, and `ios/PhotoframeShare/` is the share extension.

Tests (`Product > Test`, or `xcodebuild ... test`): unit tests run anywhere. The UI tests sign in, upload, use "Show next", change settings and delete, and add a person, sign in with their invite code, revoke and reissue it (`testPeopleAndInviteCodeSignIn`; it leaves a revoked "UI Test NNNN" person behind). `testTooManyAttemptsMessage` is skipped unless you lock out `127.0.0.1` first (ten wrong passwords with curl) and run with `TEST_RUNNER_PHOTOFRAME_TEST_LOCKED=1`. To run the UI tests signed in with an invite code instead of the owner password, pass `TEST_RUNNER_PHOTOFRAME_TEST_PASSWORD=<code>` to `xcodebuild`. The UI tests must point at a local dev server (see "Test without the hardware") with at least one photo in the simulator's library (`xcrun simctl addmedia booted photo.jpg`). They refuse to run against `workers.dev`. Plain `http://` is allowed only for local addresses. `ShareExtensionUITests` drives the real share sheet: it opens Photos, shares a photo to Photoframe, sends it and checks it appears in the app's library, and checks the "sign in first" message when signed out.

## Frame API

`GET /api/frame/next?have=<photo id>&advance=0|1&mv=&pct=&usb=&rssi=&fw=` with `Authorization: Bearer <FRAME_TOKEN>`.

| Status | Meaning |
| --- | --- |
| 200 | Body is 192,000 bytes: 800x480, 4 bits per pixel, left pixel in the high nibble. `X-Photo-Id` names it |
| 304 | Keep showing the current picture |
| 204 | Nothing uploaded yet |

`X-Sleep-Seconds` is always present and says when to ask again. Ink codes: 0 black, 1 white, 2 yellow, 3 red, 5 blue, 6 green.

## Hardware notes

Taken from [Waveshare's source](https://github.com/waveshareteam/ESP32-S3-PhotoPainter); see `firmware/src/board.h`.

| Function | GPIO |
| --- | --- |
| Display DC / CS / SCK / MOSI / RST / BUSY | 8 / 9 / 10 / 11 / 12 / 13 |
| I2C SDA / SCL (AXP2101 power chip at 0x34) | 47 / 48 |
| BOOT / KEY buttons (active low) | 0 / 4 |
| Red / green LED (active low) | 45 / 42 |

## Verified on hardware

Checked on a real ESP32-S3-PhotoPainter on 2026-11-24, powered over USB:

- **Display init and refresh.** Waveshare's register sequence works at 10 MHz SPI. A full refresh takes about 30 s.
- **Panel deep-sleep command** (`0x07 0xA5`). A second refresh after `epdSleep()` works; the reset in `epdShow()` wakes the panel.
- **Orientation.** The default came out the right way up with the frame as tested. The flip setting covers the other case.
- **WiFi, download and power chip.** The frame joins 2.4 GHz WiFi, fetches all 192,000 bytes over HTTPS, and finds the AXP2101.
- **Button wake.** A button press wakes the frame from deep sleep and fetches the next picture. A press with only one photo in the library gets a 304 and no refresh.

The serial port is the chip's built-in USB port, so it disappears while the frame sleeps. To flash a sleeping frame, put it in BOOT mode first (hold BOOT, tap power/reset, release BOOT). Some serial monitors reset the chip when they open the port, which makes a button wake look like a power-on.

## Not yet verified

- **Timer wake.** The frame was only woken by button and reset, never left for the full 30 minutes.
- **Running on battery.** All testing was on USB power.
- **Ink colours used for dithering** (`INKS` in `server/public/epd.js`). Approximate values for Spectra 6; tune them against the real panel if colours look off.
- **Battery life.** The firmware uses plain deep sleep and leaves the power chip's rails on, as the stock firmware does in its photo mode. Sleep current has not been measured.

## Security

- **Credentials.** Everything except previews needs the owner password, an invite code, or (for the frame's endpoint only) the frame token. All three are sent as `Authorization: Bearer ...` over HTTPS. There are no sessions: the web page keeps the password or code in the browser's local storage, the app in the Keychain.
- **Invite codes** are 12 characters from a 30-letter alphabet (about 59 random bits) and are stored only as SHA-256 hashes. With the sign-in limit, guessing one is not practical. Revoke or reissue a code if it leaks.
- **The owner password** is chosen by you, so it is the weakest secret: make it long. The sign-in limit slows guessing from one IP (40 guesses an hour at most) but someone with many IPs gets more.
- **Sign-in limit.** See "Sign-in limit" above. Counts are kept per IP from Cloudflare's `CF-Connecting-IP` header, in the `auth_failures` table.
- **The frame token** is not rate-limited (so a lockout can never strand the frame); it must be long and random (`openssl rand -hex 24`).
- **Previews** are served by photo id alone (128 random bits) so the page can show them in `<img>` tags.
- **People can delete.** Anyone with a valid code can delete any photo and change settings. Revoke a code to stop that person.
- WiFi credentials and the frame token are compiled into the firmware, so anyone with the frame and a USB cable can read them.

## Rolling out invite codes to production (NOT YET RUN)

The invite-code change was built and tested only against the local dev server. Production (`https://photoframe.photoframe-server.workers.dev`) still runs the old Worker and has not had the new migration. To roll it out, from `server/`:

```bash
cd server
npx wrangler d1 migrations list photoframe --remote     # should list 0002_invite_codes.sql as pending
npx wrangler d1 migrations apply photoframe --remote    # same as: npm run migrate
npx wrangler deploy                                     # same as: npm run deploy
```

Run the migration **before** the deploy: the new Worker reads the new tables and column, while the old Worker keeps working against the migrated database (the migration only adds a column and two tables; existing photos are untouched). `UPLOAD_PASSWORD` and `FRAME_TOKEN` do not change, so the frame, the web page and the installed iPhone app keep working without signing in again. Then rebuild and install the iPhone app to get the People screen and "added by"; the old app keeps working meanwhile.

## Next: text a photo to the frame

Planned as a second way in, using the same storage and frame API. The dithering code in `epd.js` has no browser dependencies so the Worker can reuse it for pictures that arrive by MMS.
