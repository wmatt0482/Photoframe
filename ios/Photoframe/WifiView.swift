import SwiftUI

/// The Wi-Fi networks the frame should remember. A network added here is
/// collected by the frame at its next check-in, so it has to be added while
/// the frame is still online.
struct WifiView: View {
    @Environment(AppModel.self) private var model
    @State private var list: WifiList?
    @State private var name = ""
    @State private var password = ""
    @State private var message: String?
    @State private var busy = false

    var body: some View {
        Form {
            if let list {
                if let current = list.current, !current.isEmpty {
                    Section("Frame") {
                        LabeledContent("Connected to", value: current)
                    }
                }
                if !list.supported {
                    Section {
                        Text("The frame needs newer software before it can collect networks from here. Anything you add waits until then.")
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    if list.networks.isEmpty {
                        Text("None yet.").foregroundStyle(.secondary)
                    }
                    ForEach(list.networks) { network in
                        LabeledContent(network.ssid, value: network.onFrame ? "On the frame" : "Waiting for the frame")
                    }
                    .onDelete { offsets in
                        let names = offsets.map { list.networks[$0].ssid }
                        Task { for ssid in names { await run { try await $0.removeWifi(ssid: ssid) } } }
                    }
                } header: {
                    Text("Added from this app")
                } footer: {
                    Text("Swipe a network to remove it. The Wi-Fi the frame was first set up with is always kept.")
                }
            } else if message == nil {
                ProgressView()
            }

            Section {
                TextField("Network name", text: $name)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("wifi-name")
                TextField("Password", text: $password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("wifi-password")
                Button("Add Network") {
                    let ssid = name, pass = password
                    Task {
                        if await run({ try await $0.addWifi(ssid: ssid, password: pass) }) {
                            name = ""
                            password = ""
                        }
                    }
                }
                .disabled(name.isEmpty || busy)
                .accessibilityIdentifier("wifi-add")
            } header: {
                Text("Add a network")
            } footer: {
                Text("Type the name exactly as it appears in Wi-Fi settings, capitals included. The frame picks it up at its next check-in; after that the password is erased from the server. Leave the password empty for an open network.")
            }

            if let message {
                Section { Text(message).foregroundStyle(.red) }
            }
        }
        .navigationTitle("Wi-Fi Networks")
        .navigationBarTitleDisplayMode(.inline)
        .task { await run { try await $0.wifi() } }
        .refreshable { await run { try await $0.wifi() } }
    }

    /// Runs a request that answers with the whole list. Returns whether it worked.
    @discardableResult
    private func run(_ call: (PhotoframeAPI) async throws -> WifiList) async -> Bool {
        busy = true
        defer { busy = false }
        do {
            if let fresh = try await model.wifi(call) { list = fresh }
            message = nil
            return true
        } catch {
            message = error.localizedDescription
            return false
        }
    }
}
