import PhotosUI
import SwiftUI

struct LibraryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var pickerItem: PhotosPickerItem?
    @State private var editing: EditorModel?
    @State private var showingSettings = false
    @State private var showingPeople = false
    @State private var loadingPhoto = false

    private let columns = [GridItem(.adaptive(minimum: 150), spacing: 8)]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 6) {
                        if let frame = model.state?.frame {
                            BatteryBadge(state: BatteryState(frame))
                            if let time = frame.chargeTimeText {
                                Text(time)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .accessibilityIdentifier("frame-charge-time")
                            }
                            if let life = model.state?.batteryLifeText {
                                Text(life)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .accessibilityIdentifier("frame-battery-life")
                            }
                        }
                        TimelineView(.periodic(from: .now, by: 15)) { _ in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(FrameDescription.summary(model.state?.frame))
                                    .accessibilityIdentifier("frame-status")
                                if let next = model.state?.nextChangeText() {
                                    Text("Next picture \(next)")
                                        .accessibilityIdentifier("frame-next-change")
                                }
                            }
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        }
                    }

                    if let error = model.errorMessage {
                        Text(error).foregroundStyle(.red)
                    }

                    if let state = model.state {
                        if state.photos.isEmpty {
                            ContentUnavailableView(
                                "No Photos Yet", systemImage: "photo.on.rectangle",
                                description: Text("Add one and it will appear on the frame the next time it checks in."))
                        } else {
                            LazyVGrid(columns: columns, spacing: 8) {
                                ForEach(state.photos) { photo in
                                    NavigationLink(value: photo) {
                                        PhotoCell(photo: photo, badge: badge(for: photo, in: state))
                                    }
                                    .accessibilityIdentifier("photo-\(photo.id)")
                                }
                            }
                            .accessibilityIdentifier("grid")
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                }
                .padding()
            }
            .navigationTitle("Photoframe")
            .navigationDestination(for: Photo.self) { photo in
                PhotoDetailView(photo: photo)
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Settings", systemImage: "gearshape") { showingSettings = true }
                        .accessibilityIdentifier("settings")
                }
                if model.isOwner {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("People", systemImage: "person.2") { showingPeople = true }
                            .accessibilityIdentifier("people")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if loadingPhoto {
                        ProgressView()
                    } else {
                        PhotosPicker(selection: $pickerItem, matching: .images, photoLibrary: .shared()) {
                            Label("Add a Photo", systemImage: "plus")
                        }
                        .disabled(model.state == nil)
                        .accessibilityIdentifier("add-photo")
                    }
                }
            }
            .refreshable { await model.refresh() }
            .task {
                // On wall power the frame checks in every 30 seconds; keep up with it.
                while !Task.isCancelled {
                    await model.refresh()
                    try? await Task.sleep(for: .seconds(30))
                }
            }
            .onChange(of: scenePhase) { _, phase in
                // Pick up check-ins and other people's uploads, like the web page does.
                if phase == .active { Task { await model.refresh() } }
            }
            .onChange(of: pickerItem) { _, item in
                guard let item else { return }
                pickerItem = nil
                Task { await open(item) }
            }
            .sheet(isPresented: $showingSettings) {
                SettingsView()
            }
            .sheet(isPresented: $showingPeople) {
                PeopleView()
            }
            .fullScreenCover(item: $editing) { editor in
                EditorView(editor: editor)
            }
        }
    }

    private func badge(for photo: Photo, in state: LibraryState) -> String? {
        if state.frame?.showing == photo.id { return "On the frame" }
        if state.nextId == photo.id { return "Up next" }
        if photo.shownCount == 0 { return "Waiting" }
        return nil
    }

    private func open(_ item: PhotosPickerItem) async {
        guard let settings = model.state?.settings else { return }
        loadingPhoto = true
        defer { loadingPhoto = false }
        do {
            guard let data = try await item.loadTransferable(type: Data.self) else {
                throw ImagePipeline.Failure.unreadableImage
            }
            let image = try await Task.detached(priority: .userInitiated) {
                try ImagePipeline.loadImage(data: data)
            }.value
            let size = try await model.pipeline.viewSize(for: settings.orientation)
            editing = EditorModel(image: image, viewSize: size, pipeline: model.pipeline)
        } catch {
            model.errorMessage = error.localizedDescription
        }
    }
}

struct PhotoCell: View {
    @Environment(AppModel.self) private var model
    let photo: Photo
    let badge: String?

    var body: some View {
        AsyncImage(url: model.api?.previewURL(photoID: photo.id)) { phase in
            switch phase {
            case .success(let image):
                image.resizable().scaledToFill()
            case .failure:
                Image(systemName: "exclamationmark.triangle").foregroundStyle(.secondary)
            default:
                ProgressView()
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity)
        .aspectRatio(5 / 3, contentMode: .fit)
        .background(Color.secondary.opacity(0.15))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(alignment: .topTrailing) {
            if let by = photo.addedBy {
                Text(by)
                    .font(.caption2)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(.thinMaterial, in: Capsule())
                    .padding(6)
            }
        }
        .overlay(alignment: .bottomLeading) {
            if let badge {
                Text(badge)
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(.thinMaterial, in: Capsule())
                    .padding(6)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(.isImage)
    }

    private var accessibilityText: String {
        let added = photo.caption.flatMap { $0.isEmpty ? nil : $0 }
            ?? "Photo added \(photo.createdDate.formatted(date: .abbreviated, time: .omitted))"
        let by = photo.addedBy.map { "added by \($0)" }
        return [added, by, badge].compactMap { $0 }.joined(separator: ", ")
    }
}

enum FrameDescription {
    static func summary(_ frame: FrameStatus?) -> String {
        guard let frame else { return "The frame has not checked in yet." }
        return "Frame last checked in \(ago(frame.seenDate))."
    }

    static func ago(_ date: Date) -> String {
        if Date().timeIntervalSince(date) < 60 { return "just now" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}

/// Battery symbol and a short line such as "Charging, 62%".
struct BatteryBadge: View {
    let state: BatteryState

    var body: some View {
        // Not a Label: inside a Form row a Label is laid out as a list label,
        // which left a tall empty row in Settings.
        HStack(spacing: 6) {
            Image(systemName: state.symbol).symbolRenderingMode(.hierarchical)
            Text(state.text)
        }
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(tint)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("frame-battery")
    }

    private var tint: Color {
        if state.isLow { return .red }
        switch state {
        case .charging, .full: return .green
        case .unknown: return .secondary
        default: return .primary
        }
    }
}
