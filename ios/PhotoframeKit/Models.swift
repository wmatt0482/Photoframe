import Foundation

// Shapes of the JSON the Worker returns (server/src/worker.js, getState).

public enum Orientation: String, Codable, CaseIterable, Sendable {
    case landscape, portrait
}

public enum PhotoOrder: String, Codable, CaseIterable, Sendable {
    case sequential, shuffle
}

public struct FrameSettings: Codable, Equatable, Sendable {
    public var orientation: Orientation
    public var flip: Bool
    /// How often the frame wakes to look for new pictures (5...1440).
    public var checkMinutes: Int
    /// How often it moves on when nothing is new; 0 = never.
    public var rotateMinutes: Int
    public var order: PhotoOrder
}

/// What the frame reported at its last check-in.
public struct FrameStatus: Codable, Equatable, Sendable {
    /// Milliseconds since 1970.
    public var seenAt: Double
    public var batteryMv: Double?
    public var batteryPct: Double?
    public var onUsb: Bool?
    /// Firmware 2 and later; nil from older firmware.
    public var batteryPresent: Bool?
    /// "no", "charging" or "full". Firmware 2 and later.
    public var charging: String?
    public var rssi: Double?
    public var firmware: String?
    /// Id of the photo on the panel.
    public var showing: String?

    public var seenDate: Date { Date(timeIntervalSince1970: seenAt / 1000) }
}

/// The frame's power state, worked out from its last check-in.
public enum BatteryState: Equatable, Sendable {
    /// Running from USB with no battery fitted.
    case pluggedInNoBattery
    case charging(percent: Int)
    case full
    /// On USB, but the firmware is too old to say whether it is charging.
    case pluggedIn(percent: Int)
    case onBattery(percent: Int)
    case unknown

    public init(_ frame: FrameStatus) {
        let usb = frame.onUsb == true
        guard frame.batteryPresent != false, let raw = frame.batteryPct, raw >= 0 else {
            self = usb ? .pluggedInNoBattery : .unknown
            return
        }
        let percent = min(100, Int(raw.rounded()))
        switch frame.charging {
        case "charging": self = .charging(percent: percent)
        case "full": self = .full
        default: self = usb ? .pluggedIn(percent: percent) : .onBattery(percent: percent)
        }
    }

    public var percent: Int? {
        switch self {
        case .charging(let p), .pluggedIn(let p), .onBattery(let p): return p
        case .full: return 100
        case .pluggedInNoBattery, .unknown: return nil
        }
    }

    public var isLow: Bool {
        if case .onBattery(let p) = self { return p <= 15 }
        return false
    }

    /// Short text, for example "Charging, 62%".
    public var text: String {
        switch self {
        case .pluggedInNoBattery: return "Plugged in, no battery"
        case .charging(let p): return "Charging, \(p)%"
        case .full: return "Fully charged"
        case .pluggedIn(let p): return "Plugged in, \(p)%"
        case .onBattery(let p): return p <= 15 ? "Battery low, \(p)%" : "Battery \(p)%"
        case .unknown: return "Battery unknown"
        }
    }

    /// SF Symbol name.
    public var symbol: String {
        switch self {
        case .pluggedInNoBattery: return "powerplug.fill"
        case .charging, .pluggedIn: return "battery.100percent.bolt"
        case .full: return "battery.100percent"
        case .unknown: return "battery.0percent"
        case .onBattery(let p):
            if p > 87 { return "battery.100percent" }
            if p > 62 { return "battery.75percent" }
            if p > 37 { return "battery.50percent" }
            if p > 15 { return "battery.25percent" }
            return "battery.0percent"
        }
    }
}

public struct Photo: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var createdAt: Double
    public var caption: String?
    public var source: String?
    public var shownCount: Int
    public var lastShownAt: Double?
    /// Who added it: a person's name or "Owner". nil for photos added before
    /// invite codes existed.
    public var addedBy: String?

    public var createdDate: Date { Date(timeIntervalSince1970: createdAt / 1000) }
}

/// Who the saved credential belongs to.
public struct Me: Codable, Equatable, Sendable {
    public enum Role: String, Codable, Sendable {
        case owner, person
    }

    public var role: Role
    public var name: String?
}

/// Someone the owner gave an invite code to (GET /api/people).
public struct Person: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var createdAt: Double
    public var codeCreatedAt: Double
    public var lastUsedAt: Double?
    public var revoked: Bool

    public var lastUsedDate: Date? { lastUsedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

/// A freshly made code. The server keeps only a hash, so this is the one
/// time it can be shown.
public struct IssuedCode: Codable, Equatable, Identifiable, Sendable {
    public var person: Person
    public var code: String

    public var id: String { code }
}

public struct LibraryState: Codable, Equatable, Sendable {
    /// nil from a server older than invite codes; treat that as the owner.
    public var me: Me?
    public var settings: FrameSettings
    public var frame: FrameStatus?
    public var currentId: String?
    public var nextId: String?
    public var photos: [Photo]

    public var isOwner: Bool { (me?.role ?? .owner) == .owner }
}

public struct UploadedPhoto: Codable, Equatable, Sendable {
    public var id: String
    public var createdAt: Double
    public var caption: String?
}
