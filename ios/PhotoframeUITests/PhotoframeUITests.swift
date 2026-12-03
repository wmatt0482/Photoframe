import XCTest

/// Sign in -> pick a photo -> send -> it appears in the library.
///
/// Needs a local dev server (see README "Test without the hardware") and at
/// least one photo in the simulator's library (`xcrun simctl addmedia`).
/// Never point this at the production server: it uploads.
final class PhotoframeUITests: XCTestCase {
    private var server: String {
        ProcessInfo.processInfo.environment["PHOTOFRAME_TEST_SERVER"] ?? "http://127.0.0.1:8787"
    }
    private var password: String {
        ProcessInfo.processInfo.environment["PHOTOFRAME_TEST_PASSWORD"] ?? "dev-password"
    }

    override func setUp() {
        continueAfterFailure = false
    }

    /// Launches signed out and signs in to the local server.
    private func launchAndSignIn(with credential: String? = nil) -> XCUIApplication {
        let app = launchAndTypeSignIn(credential ?? password)
        XCTAssertTrue(app.buttons["add-photo"].waitForExistence(timeout: 15), "did not reach the library")
        dismissSavePassword(app)
        return app
    }

    /// Launches signed out, fills in the server and the credential, and taps Sign In.
    private func launchAndTypeSignIn(_ credential: String) -> XCUIApplication {
        XCTAssertFalse(server.contains("workers.dev"), "UI tests must not run against the production server")
        let app = XCUIApplication()
        app.launchArguments = ["-ui-testing-reset"]
        app.launch()

        let serverField = app.textFields["server"]
        XCTAssertTrue(serverField.waitForExistence(timeout: 10))
        serverField.tap()
        let clear = serverField.buttons["Clear text"]
        if clear.waitForExistence(timeout: 3) { clear.tap() }
        XCTAssertTrue(["", "Server"].contains(serverField.value as? String ?? ""), "server field did not clear")
        serverField.typeText(server)
        let passwordField = app.secureTextFields["password"]
        passwordField.tap()
        passwordField.typeText(credential)
        app.buttons["sign-in"].tap()
        return app
    }

    func testSignInPickAndUpload() throws {
        let app = launchAndSignIn()
        let add = app.buttons["add-photo"]
        attach(app, "library-before")
        let before = photoCells(app).count

        // Pick the first photo in the system picker (it runs out of process).
        Thread.sleep(forTimeInterval: 1.5) // let the password sheet finish animating away
        add.tap()
        Thread.sleep(forTimeInterval: 2)
        let picked = pickFirstPhoto(app)
        XCTAssertTrue(picked, "could not pick a photo")

        // Editor: wait for the dithered preview, then send.
        let send = app.buttons["send"]
        XCTAssertTrue(send.waitForExistence(timeout: 20), "editor did not open")
        let enabled = NSPredicate(format: "isEnabled == true")
        expectation(for: enabled, evaluatedWith: send)
        waitForExpectations(timeout: 20)
        attach(app, "editor")
        send.tap()

        // Back in the library with one more photo.
        XCTAssertTrue(add.waitForExistence(timeout: 30))
        let grew = NSPredicate { _, _ in self.photoCells(app).count == before + 1 }
        expectation(for: grew, evaluatedWith: nil)
        waitForExpectations(timeout: 30)
        attach(app, "library-after")
    }

    /// Show next, settings and delete on a photo uploaded by the test above.
    func testPhotoActionsAndSettings() throws {
        let app = launchAndSignIn()
        Thread.sleep(forTimeInterval: 1.5)
        let cells = photoCells(app)
        guard let first = cells.first else { throw XCTSkip("no photos on the local server") }
        let before = cells.count

        // Show next -> badge says "Up next".
        tap(first, until: app.buttons["show-next"], in: app)
        attach(app, "detail")
        app.buttons["show-next"].tap()
        XCTAssertTrue(app.buttons["add-photo"].waitForExistence(timeout: 10))
        let upNext = NSPredicate { _, _ in 
            let label = self.photoCells(app).first?.label ?? ""
            // "On the frame" wins over "Up next" when the photo is already showing (as on the web page).
            return label.contains("Up next") || label.contains("On the frame")
        }
        expectation(for: upNext, evaluatedWith: nil)
        waitForExpectations(timeout: 10)

        // Settings: flip on, save; then flip back off and save.
        for _ in 0..<2 {
            app.buttons["settings"].tap()
            let flip = app.switches["Pictures appear upside down, flip them"]
            XCTAssertTrue(flip.waitForExistence(timeout: 10))
            attach(app, "settings")
            flip.switches.firstMatch.tap()
            app.buttons["save-settings"].tap()
            XCTAssertTrue(app.buttons["add-photo"].waitForExistence(timeout: 10))
            Thread.sleep(forTimeInterval: 1)
        }

        // Delete the newest photo.
        photoCells(app)[0].tap()
        XCTAssertTrue(app.buttons["delete"].waitForExistence(timeout: 10))
        app.buttons["delete"].tap()
        let confirm = app.sheets.buttons["Delete"].exists ? app.sheets.buttons["Delete"] : app.buttons.matching(identifier: "Delete").element(boundBy: 1)
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.buttons["add-photo"].waitForExistence(timeout: 10))
        let shrank = NSPredicate { _, _ in self.photoCells(app).count == before - 1 }
        expectation(for: shrank, evaluatedWith: nil)
        waitForExpectations(timeout: 10)
    }

    /// Owner: People -> add a person -> the code is shown once. That person
    /// signs in with the code and sees no People button. The owner revokes the
    /// code (it stops working), then issues a new one (it works).
    func testPeopleAndInviteCodeSignIn() throws {
        let name = "UI Test \(Int.random(in: 1000...9999))"

        // Owner adds a person.
        var app = launchAndSignIn()
        let people = app.buttons["people"]
        tap(people, until: app.textFields["person-name"], in: app)
        attach(app, "people-empty-form")
        app.textFields["person-name"].tap()
        app.textFields["person-name"].typeText(name)
        app.buttons["add-person"].tap()
        let codeText = app.staticTexts["issued-code"]
        XCTAssertTrue(codeText.waitForExistence(timeout: 10), "no code shown")
        let code = codeText.label
        XCTAssertTrue(code.range(of: #"^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$"#, options: .regularExpression) != nil, "odd code \(code)")
        app.buttons["copy-code"].tap()
        XCTAssertTrue(app.buttons["Copied"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["share-code"].exists)
        attach(app, "issued-code")
        app.buttons["code-done"].tap()
        let row = app.buttons["person-\(name)"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        attach(app, "people-list")
        app.terminate()

        // The person signs in with the code, typed in lower case.
        app = launchAndSignIn(with: code.lowercased())
        XCTAssertFalse(app.buttons["people"].exists, "a person must not see People")
        attach(app, "library-as-person")
        app.terminate()

        // Owner revokes it.
        app = launchAndSignIn()
        tap(app.buttons["people"], until: app.buttons["person-\(name)"], in: app)
        app.buttons["person-\(name)"].tap()
        let revoke = dialogButton(app, "Revoke")
        XCTAssertTrue(revoke.waitForExistence(timeout: 5))
        attach(app, "person-actions")
        revoke.tap()
        let revokedRow = NSPredicate { _, _ in app.buttons["person-\(name)"].label.contains("Revoked") }
        expectation(for: revokedRow, evaluatedWith: nil)
        waitForExpectations(timeout: 10)
        app.terminate()

        // The revoked code is refused.
        app = launchAndTypeSignIn(code)
        let error = app.staticTexts["sign-in-error"]
        XCTAssertTrue(error.waitForExistence(timeout: 15))
        XCTAssertEqual(error.label, "That password or invite code was not accepted.")
        attach(app, "revoked-code-refused")
        app.terminate()

        // Owner issues a new code; it works.
        app = launchAndSignIn()
        tap(app.buttons["people"], until: app.buttons["person-\(name)"], in: app)
        app.buttons["person-\(name)"].tap()
        let reissue = dialogButton(app, "New Code")
        XCTAssertTrue(reissue.waitForExistence(timeout: 5))
        reissue.tap()
        XCTAssertTrue(app.staticTexts["issued-code"].waitForExistence(timeout: 10))
        let fresh = app.staticTexts["issued-code"].label
        XCTAssertNotEqual(fresh, code)
        app.buttons["code-done"].tap()
        app.terminate()

        app = launchAndSignIn(with: fresh)
        XCTAssertFalse(app.buttons["people"].exists)
        app.terminate()

        // Tidy up: revoke the test person again.
        app = launchAndSignIn()
        tap(app.buttons["people"], until: app.buttons["person-\(name)"], in: app)
        app.buttons["person-\(name)"].tap()
        dialogButton(app, "Revoke").tap()
        expectation(for: revokedRow, evaluatedWith: nil)
        waitForExpectations(timeout: 10)
    }

    /// The sign-in limit's message. Opt-in, because it needs the simulator's
    /// IP (127.0.0.1 on the local server) locked out first, for example with
    /// ten wrong passwords from curl; run with PHOTOFRAME_TEST_LOCKED=1 and
    /// clear the lockout afterwards (README, "Test without the hardware").
    func testTooManyAttemptsMessage() throws {
        guard ProcessInfo.processInfo.environment["PHOTOFRAME_TEST_LOCKED"] == "1" else {
            throw XCTSkip("set PHOTOFRAME_TEST_LOCKED=1 after locking out 127.0.0.1")
        }
        let app = launchAndTypeSignIn(password)
        let error = app.staticTexts["sign-in-error"]
        XCTAssertTrue(error.waitForExistence(timeout: 15))
        XCTAssertTrue(error.label.hasPrefix("Too many attempts. Try again in "), error.label)
        XCTAssertTrue(error.label.hasSuffix(" minutes.") || error.label.hasSuffix(" minute."), error.label)
        attach(app, "too-many-attempts")
    }

    /// A button in a confirmation dialog (an action sheet or a popover, depending on the OS).
    private func dialogButton(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    /// Taps, and taps again if a late system sheet (the password prompt) ate the first tap.
    private func tap(_ element: XCUIElement, until result: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<3 {
            element.tap()
            if result.waitForExistence(timeout: 4) { return }
            if app.buttons["Not Now"].exists { app.buttons["Not Now"].tap() }
        }
        XCTFail("tapping \(element) did not show \(result)")
    }

    /// iOS offers to save the password after signing in; it covers the screen.
    private func dismissSavePassword(_ app: XCUIApplication) {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            for button in [app.buttons["Not Now"], springboard.buttons["Not Now"]] where button.exists {
                button.tap()
                return
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
    }

    private func photoCells(_ app: XCUIApplication) -> [XCUIElement] {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'photo-'")).allElementsBoundByIndex
    }

    private func pickFirstPhoto(_ app: XCUIApplication) -> Bool {
        // The system picker's thumbnails (newest first on iOS 27). The picker
        // runs out of process but its grid shows up in the app's tree.
        let thumbnail = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        guard thumbnail.waitForExistence(timeout: 20) else {
            print(app.debugDescription)
            return false
        }
        attach(XCUIScreen.main, "picker")
        thumbnail.tap()
        return true
    }

    private func attach(_ target: XCUIScreenshotProviding, _ name: String) {
        let attachment = XCTAttachment(screenshot: target.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
