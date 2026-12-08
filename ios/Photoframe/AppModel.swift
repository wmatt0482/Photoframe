import Foundation
import Observation

/// App-wide state: who we are signed in as and the library the server returned.
@MainActor
@Observable
final class AppModel {
    private(set) var api: PhotoframeAPI?
    private(set) var state: LibraryState?
    var signInMessage: String?
    var errorMessage: String?

    /// Battery readings for the chart in Settings.
    private(set) var batteryPoints: [BatteryPoint] = []
    /// "Alert me to plug it in" (see Alerts.swift).
    var alertsOn = UserDefaults.standard.bool(forKey: AppModel.alertsKey) {
        didSet { UserDefaults.standard.set(alertsOn, forKey: AppModel.alertsKey) }
    }
    var alertsMessage: String?
    static let alertsKey = "batteryAlerts"
    static let pushTokenKey = "pushToken"
    /// So the app delegate can hand over the push token.
    static weak var current: AppModel?

    let pipeline = ImagePipeline()
    private let store: CredentialStore

    init(store: CredentialStore = CredentialStore()) {
        self.store = store
        store.migrateLegacyItems()
        // UI tests start from a clean sign-in screen.
        if ProcessInfo.processInfo.arguments.contains("-ui-testing-reset") {
            try? store.forgetPassword()
        }
        if let saved = store.load() {
            api = PhotoframeAPI(credentials: saved)
        }
        AppModel.current = self
    }

    /// Runs one Wi-Fi request for WifiView; nil (not an error) when signed out.
    func wifi<T>(_ call: (PhotoframeAPI) async throws -> T) async throws -> T? {
        guard let api else { return nil }
        return try await call(api)
    }

    func loadBattery() async {
        guard let api, let points = try? await api.batteryHistory() else { return }
        batteryPoints = points
    }

    var isSignedIn: Bool { api != nil }
    /// Only the owner (the upload password) can manage people.
    var isOwner: Bool { state?.isOwner ?? false }
    var savedServerText: String { store.serverText ?? ServerCredentials.defaultServer }

    func signIn(server: String, password: String) async {
        guard let url = ServerCredentials.parseServer(server) else {
            signInMessage = "Enter the server address, starting with https://"
            return
        }
        let candidate = PhotoframeAPI(credentials: ServerCredentials(serverURL: url, password: password))
        do {
            state = try await candidate.state()
            try store.save(candidate.credentials)
            api = candidate
            signInMessage = nil
            resumeAlerts()
        } catch {
            signInMessage = error.localizedDescription
        }
    }

    func signOut(message: String? = nil) {
        forgetPushDevice()
        try? store.forgetPassword()
        api = nil
        state = nil
        signInMessage = message
    }

    func refresh() async {
        guard let api else { return }
        do {
            state = try await api.state()
            errorMessage = nil
        } catch {
            handle(error)
        }
    }

    /// Runs an API call; a 401 sends the person back to sign in, like the web page.
    func perform(_ work: (PhotoframeAPI) async throws -> Void) async -> Bool {
        guard let api else { return false }
        do {
            try await work(api)
            return true
        } catch {
            handle(error)
            return false
        }
    }

    func saveSettings(_ settings: FrameSettings) async throws {
        guard let api else { return }
        do {
            let saved = try await api.updateSettings(settings)
            state?.settings = saved
        } catch APIError.unauthorized {
            signOut(message: APIError.unauthorized.localizedDescription)
            throw APIError.unauthorized
        }
    }

    private func handle(_ error: Error) {
        if case APIError.unauthorized = error {
            signOut(message: error.localizedDescription)
        } else if !(error is CancellationError) {
            errorMessage = error.localizedDescription
        }
    }
}
