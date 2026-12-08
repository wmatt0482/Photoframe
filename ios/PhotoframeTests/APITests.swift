import XCTest
@testable import Photoframe

final class APITests: XCTestCase {
    func testParseServer() {
        XCTAssertEqual(ServerCredentials.parseServer(" https://example.com/ ")?.absoluteString, "https://example.com")
        XCTAssertEqual(ServerCredentials.parseServer("http://127.0.0.1:8787")?.absoluteString, "http://127.0.0.1:8787")
        XCTAssertNil(ServerCredentials.parseServer("example.com"))
        XCTAssertNil(ServerCredentials.parseServer("ftp://example.com"))
    }

    func testDecodesState() throws {
        let json = """
        {"settings":{"orientation":"portrait","flip":true,"checkMinutes":30,"rotateMinutes":1440,"order":"shuffle"},
         "frame":{"seenAt":1764000000000,"batteryMv":4012,"batteryPct":87,"onUsb":false,"rssi":-61,"firmware":"1.0","showing":null},
         "currentId":null,"nextId":"abc",
         "photos":[{"id":"abc","createdAt":1764000000000,"caption":"","source":"web","shownCount":0,"lastShownAt":null}]}
        """
        let state = try JSONDecoder().decode(LibraryState.self, from: Data(json.utf8))
        XCTAssertEqual(state.settings.orientation, .portrait)
        XCTAssertEqual(state.frame?.batteryPct, 87)
        XCTAssertEqual(state.photos.first?.shownCount, 0)
        XCTAssertEqual(state.nextId, "abc")
    }

    func testKeychainRoundTrip() throws {
        let store = KeychainStore(service: "com.matthuber.photoframe.tests")
        try store.set("secret", for: "t")
        XCTAssertEqual(store.string(for: "t"), "secret")
        try store.set("changed", for: "t")
        XCTAssertEqual(store.string(for: "t"), "changed")
        try store.set(nil, for: "t")
        XCTAssertNil(store.string(for: "t"))
    }

    func testMultipartLayout() {
        var form = MultipartForm()
        form.addFile(name: "frame", filename: "frame.bin", type: "application/octet-stream", data: Data([1, 2, 3]))
        let body = String(decoding: form.finish(), as: UTF8.self)
        XCTAssertTrue(body.contains("name=\"frame\"; filename=\"frame.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"))
        XCTAssertTrue(body.hasSuffix("--\(form.boundary)--\r\n"))
    }

    func testBatteryStateCoversEveryPowerCase() {
        func frame(pct: Double?, usb: Bool, present: Bool?, charging: String?) -> FrameStatus {
            FrameStatus(seenAt: 0, batteryMv: nil, batteryPct: pct, onUsb: usb,
                        batteryPresent: present, charging: charging, rssi: nil, firmware: nil, showing: nil)
        }
        XCTAssertEqual(BatteryState(frame(pct: -1, usb: true, present: false, charging: "no")), .pluggedInNoBattery)
        XCTAssertEqual(BatteryState(frame(pct: 62, usb: true, present: true, charging: "charging")), .charging(percent: 62))
        XCTAssertEqual(BatteryState(frame(pct: 100, usb: true, present: true, charging: "full")), .full)
        XCTAssertEqual(BatteryState(frame(pct: 80, usb: true, present: nil, charging: nil)), .pluggedIn(percent: 80))
        XCTAssertEqual(BatteryState(frame(pct: 80, usb: false, present: true, charging: "no")), .onBattery(percent: 80))
        XCTAssertEqual(BatteryState(frame(pct: nil, usb: false, present: nil, charging: nil)), .unknown)
        let low = BatteryState(frame(pct: 9, usb: false, present: true, charging: "no"))
        XCTAssertTrue(low.isLow)
        XCTAssertEqual(low.text, "Battery low, 9%")
        XCTAssertEqual(BatteryState(frame(pct: 62, usb: true, present: true, charging: "charging")).text, "Charging, 62%")

        var charging = frame(pct: 62, usb: true, present: true, charging: "charging")
        XCTAssertNil(charging.chargeTimeText)
        charging.chargeMinutesLeft = 45
        XCTAssertEqual(charging.chargeTimeText, "About 45 min until full")
        charging.chargeMinutesLeft = 80
        XCTAssertEqual(charging.chargeTimeText, "About 1 h 20 min until full")
        charging.chargeMinutesLeft = 120
        XCTAssertEqual(charging.chargeTimeText, "About 2 h until full")
        charging.charging = "full"
        XCTAssertNil(charging.chargeTimeText)
    }

    func testForecastAndNextChangeText() throws {
        let json = #"{"settings":{"orientation":"landscape","flip":false,"order":"shuffle","checkMinutes":30,"rotateMinutes":120},"photos":[],"nextChangeAt":1796750000000,"batteryDaysLeft":13.6}"#
        var state = try JSONDecoder().decode(LibraryState.self, from: Data(json.utf8))
        XCTAssertEqual(state.batteryLifeText, "About 14 days until it needs charging")
        state.batteryDaysLeft = 0.4
        XCTAssertEqual(state.batteryLifeText, "Needs charging within a day")
        state.batteryDaysLeft = nil
        XCTAssertNil(state.batteryLifeText)

        let due = Date(timeIntervalSince1970: 1_796_750_000)
        XCTAssertEqual(state.nextChangeText(now: due.addingTimeInterval(-30)), "any moment now")
        XCTAssertEqual(state.nextChangeText(now: due.addingTimeInterval(120)), "any moment now")
        XCTAssertNil(state.nextChangeText(now: due.addingTimeInterval(3600)), "well overdue: the frame is offline")
        XCTAssertTrue(state.nextChangeText(now: due.addingTimeInterval(-1200))?.hasPrefix("around ") ?? false)
        XCTAssertFalse(state.nextChangeText(now: due.addingTimeInterval(-3 * 86_400))?.hasPrefix("around ") ?? true)
        state.nextChangeAt = nil
        XCTAssertNil(state.nextChangeText())

        let refused = try JSONDecoder().decode(PushResult.self, from: Data(#"{"configured":true,"sent":0,"refused":"InvalidProviderToken"}"#.utf8))
        XCTAssertEqual(refused.refused, "InvalidProviderToken")
    }

    func testDecodesWifiList() throws {
        let json = #"{"current":"Home","supported":true,"networks":[{"ssid":"Mom & Dad","onFrame":false}]}"#
        let list = try JSONDecoder().decode(WifiList.self, from: Data(json.utf8))
        XCTAssertEqual(list.current, "Home")
        XCTAssertEqual(list.networks, [WifiNetwork(ssid: "Mom & Dad", onFrame: false)])
        let old = try JSONDecoder().decode(WifiList.self, from: Data(#"{"current":null,"supported":false,"networks":[]}"#.utf8))
        XCTAssertNil(old.current)
        XCTAssertFalse(old.supported)
    }

    func testDecodesBatteryPointAndAlerts() throws {
        let point = try JSONDecoder().decode(BatteryPoint.self, from: Data(#"{"t":1796740000000,"pct":87,"state":"charging"}"#.utf8))
        XCTAssertEqual(point.pct, 87)
        XCTAssertEqual(point.date.timeIntervalSince1970, 1_796_740_000)
        let result = try JSONDecoder().decode(PushResult.self, from: Data(#"{"configured":false}"#.utf8))
        XCTAssertFalse(result.configured)
        XCTAssertNil(result.sent)
    }
}
