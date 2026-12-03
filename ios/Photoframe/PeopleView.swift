import SwiftUI
import UIKit

/// Owner only: the people who have invite codes. Add someone, revoke a code,
/// or give someone a new code (the old one stops working).
struct PeopleView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var people: [Person]?
    @State private var newName = ""
    @State private var working = false
    @State private var error: String?
    @State private var acting: Person?
    @State private var issued: IssuedCode?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    TextField("Name, for example Grandma", text: $newName)
                        .textInputAutocapitalization(.words)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(add)
                        .accessibilityIdentifier("person-name")
                    Button("Create Invite Code", systemImage: "plus", action: add)
                        .disabled(working || newName.trimmingCharacters(in: .whitespaces).isEmpty)
                        .accessibilityIdentifier("add-person")
                } header: {
                    Text("Add a person")
                } footer: {
                    Text("Each person gets their own code and types it where the password goes.")
                }

                if let error {
                    Section {
                        Text(error)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("people-error")
                    }
                }

                Section("People") {
                    if let people {
                        if people.isEmpty {
                            Text("Nobody yet.").foregroundStyle(.secondary)
                        }
                        ForEach(people) { person in
                            Button { acting = person } label: { PersonRow(person: person) }
                                .foregroundStyle(.primary)
                                .accessibilityIdentifier("person-\(person.name)")
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                }
                .disabled(working)
            }
            .navigationTitle("People")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("people-done")
                }
            }
            .refreshable { await load() }
            .task { await load() }
            .confirmationDialog(acting?.name ?? "", isPresented: actingBinding, titleVisibility: .visible, presenting: acting) { person in
                Button("New Code") { Task { await reissue(person) } }
                    .accessibilityIdentifier("reissue")
                if !person.revoked {
                    Button("Revoke", role: .destructive) { Task { await revoke(person) } }
                        .accessibilityIdentifier("revoke")
                }
            } message: { person in
                Text(person.revoked
                     ? "A new code lets \(person.name) sign in again."
                     : "“New Code” replaces \(person.name)'s code. “Revoke” stops it working. Either way the current code stops working at once.")
            }
            .sheet(item: $issued) { issued in
                IssuedCodeView(issued: issued, server: model.api?.credentials.serverURL)
            }
        }
    }

    private var actingBinding: Binding<Bool> {
        Binding(get: { acting != nil }, set: { if !$0 { acting = nil } })
    }

    private func load() async {
        if let list = await run({ try await $0.people() }) { people = list }
    }

    private func add() {
        let name = newName.trimmingCharacters(in: .whitespaces)
        guard !working, !name.isEmpty else { return }
        Task {
            if let code = await run({ try await $0.addPerson(name: name) }) {
                newName = ""
                issued = code
                await load()
            }
        }
    }

    private func reissue(_ person: Person) async {
        if let code = await run({ try await $0.reissueCode(personID: person.id) }) {
            issued = code
            await load()
        }
    }

    private func revoke(_ person: Person) async {
        if await run({ try await $0.revoke(personID: person.id) }) != nil {
            await load()
        }
    }

    /// Errors stay on this screen; a 401 signs out, as everywhere else.
    private func run<T>(_ work: (PhotoframeAPI) async throws -> T) async -> T? {
        guard let api = model.api else { return nil }
        working = true
        defer { working = false }
        do {
            let result = try await work(api)
            error = nil
            return result
        } catch APIError.unauthorized {
            dismiss()
            model.signOut(message: APIError.unauthorized.localizedDescription)
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
        return nil
    }
}

private struct PersonRow: View {
    let person: Person

    var body: some View {
        HStack {
            Text(person.name)
                .strikethrough(person.revoked)
                .foregroundStyle(person.revoked ? .secondary : .primary)
            Spacer()
            Text(status)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private var status: String {
        if person.revoked { return "Revoked" }
        guard let used = person.lastUsedDate else { return "Not used yet" }
        return "Used \(FrameDescription.ago(used))"
    }
}

/// Shows a new code once, with copy and share. The server keeps only a hash,
/// so after "Done" nobody can see this code again.
struct IssuedCodeView: View {
    let issued: IssuedCode
    let server: URL?
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(issued.code)
                        .font(.system(.title, design: .monospaced).weight(.semibold))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .accessibilityIdentifier("issued-code")
                } header: {
                    Text("\(issued.person.name)'s invite code")
                } footer: {
                    Text("This is the only time the code is shown. Send it to \(issued.person.name); they type it where the password goes.")
                }

                Section {
                    Button(copied ? "Copied" : "Copy Code", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        UIPasteboard.general.string = issued.code
                        copied = true
                    }
                    .accessibilityIdentifier("copy-code")
                    ShareLink(item: message) {
                        Label("Share…", systemImage: "square.and.arrow.up")
                    }
                    .accessibilityIdentifier("share-code")
                }
            }
            .navigationTitle("New Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("code-done")
                }
            }
            // A swipe should not lose the code by accident.
            .interactiveDismissDisabled()
        }
    }

    private var message: String {
        var text = "Your Photoframe invite code is \(issued.code)."
        if let server { text += " Open \(server.absoluteString) and enter it where it asks for the password." }
        return text
    }
}
