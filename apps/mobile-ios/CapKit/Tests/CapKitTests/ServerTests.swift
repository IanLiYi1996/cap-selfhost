import Foundation
import Testing
@testable import CapKit

@Suite struct ServerTests {
    @Test func readsServerAddressesAsTyped() {
        #expect(CapEnvironment(userInput: " cap.example.com ", allowInsecureLocalhost: false)?.baseURL.absoluteString == "https://cap.example.com")
        #expect(CapEnvironment(userInput: "https://Cap.Example.com/", allowInsecureLocalhost: false)?.baseURL.absoluteString == "https://cap.example.com")
        #expect(CapEnvironment(userInput: "cap.example.com:8443", allowInsecureLocalhost: false)?.baseURL.port == 8443)
        #expect(CapEnvironment(userInput: "http://localhost:3000", allowInsecureLocalhost: true)?.baseURL.port == 3000)
    }

    @Test func rejectsUnusableServerAddresses() {
        #expect(CapEnvironment(userInput: "", allowInsecureLocalhost: false) == nil)
        #expect(CapEnvironment(userInput: "http://cap.example.com", allowInsecureLocalhost: false) == nil)
        #expect(CapEnvironment(userInput: "http://localhost:3000", allowInsecureLocalhost: false) == nil)
        #expect(CapEnvironment(userInput: "cap.example.com/s/abc", allowInsecureLocalhost: false) == nil)
    }

    @Test func displaysAddressWithoutDefaultScheme() throws {
        let remote = try #require(CapEnvironment(userInput: "cap.example.com:8443", allowInsecureLocalhost: false))
        #expect(remote.displayAddress == "cap.example.com:8443")
        let local = try #require(CapEnvironment(userInput: "http://localhost:3000", allowInsecureLocalhost: true))
        #expect(local.displayAddress == "http://localhost:3000")
    }

    @Test func switchingServerMovesRequestsAndCredentials() throws {
        let server = CapServer(.production)
        let api = CapAPI(server: server, transport: RecordingTransport { _ in (200, Data()) }, credentials: { testCredentials })
        let selfHosted = try #require(CapEnvironment(userInput: "cap.example.com", allowInsecureLocalhost: false))
        server.switchTo(selfHosted)

        let url = try api.makeURL(APIRequest(path: ["api", "mobile", "session", "config"]))
        #expect(url.absoluteString == "https://cap.example.com/api/mobile/session/config")
        #expect(api.authorizationHeader(for: URL(string: "https://cap.example.com/api/x")!) != nil)
        #expect(api.authorizationHeader(for: URL(string: "https://cap.so/api/x")!) == nil)
    }

    @Test func savedServerRoundTripsThroughDefaults() throws {
        let suite = "ServerTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(ServerPreference.saved(in: defaults, allowInsecureLocalhost: false) == nil)
        let selfHosted = try #require(CapEnvironment(userInput: "cap.example.com", allowInsecureLocalhost: false))
        ServerPreference.save(selfHosted, in: defaults)
        #expect(ServerPreference.saved(in: defaults, allowInsecureLocalhost: false) == selfHosted)

        defaults.set("http://localhost:3000", forKey: ServerPreference.key)
        #expect(ServerPreference.saved(in: defaults, allowInsecureLocalhost: false) == nil)
    }
}
