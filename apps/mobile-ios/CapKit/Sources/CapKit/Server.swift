import Foundation
import Synchronization

/// The Cap server the app talks to. Shared by the API client, the image pipeline and the upload
/// engine, so choosing another server while signed out reaches all of them at once.
public final class CapServer: Sendable {
    private let current: Mutex<CapEnvironment>

    public init(_ environment: CapEnvironment) {
        current = Mutex(environment)
    }

    public var environment: CapEnvironment {
        current.withLock { $0 }
    }

    public func switchTo(_ environment: CapEnvironment) {
        current.withLock { $0 = environment }
    }
}

extension CapEnvironment {
    /// What someone types into the server field: `cap.example.com`, `https://cap.example.com/`.
    public init?(userInput: String, allowInsecureLocalhost: Bool) {
        let trimmed = userInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        self.init(string: candidate, allowInsecureLocalhost: allowInsecureLocalhost)
    }

    /// The address as people write it: the host, plus the port and scheme when they are not the defaults.
    public var displayAddress: String {
        let host = baseURL.host() ?? baseURL.absoluteString
        let port = baseURL.port.map { ":\($0)" } ?? ""
        return baseURL.scheme == "https" ? "\(host)\(port)" : "\(baseURL.scheme ?? "http")://\(host)\(port)"
    }
}

/// The server picked on the sign-in screen, kept in the app group so the broadcast extension
/// uploads to the same place.
public enum ServerPreference {
    public static let key = "CapServerURL"

    public static func saved(in defaults: UserDefaults?, allowInsecureLocalhost: Bool) -> CapEnvironment? {
        guard let raw = defaults?.string(forKey: key) else { return nil }
        return CapEnvironment(string: raw, allowInsecureLocalhost: allowInsecureLocalhost)
    }

    public static func save(_ environment: CapEnvironment, in defaults: UserDefaults?) {
        defaults?.set(environment.baseURL.absoluteString, forKey: key)
    }
}
