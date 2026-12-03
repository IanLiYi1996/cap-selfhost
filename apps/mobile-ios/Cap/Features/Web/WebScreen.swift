import CapKit
import SwiftUI
import UIKit
import WebKit

/// A page of the Cap website inside the app, for what only the web has: a Cap's Ask, Materials and live
/// captions, knowledge search across meetings, and organization settings such as the transcription
/// vocabulary. It opens through `/api/mobile-web/session`, which signs the web view in as the app's user, so
/// nothing asks to sign in again.
struct WebDestination: Hashable {
    let path: String
    let title: String

    static func cap(_ id: CapID) -> WebDestination {
        WebDestination(path: "/s/\(id.rawValue)", title: "Ask & Materials")
    }

    static let knowledge = WebDestination(path: "/dashboard/knowledge", title: "Knowledge")
    static let organization = WebDestination(
        path: "/dashboard/settings/organization/transcription",
        title: "Organization on the web"
    )
}

struct WebScreen: View {
    let destination: WebDestination
    @Environment(SessionModel.self) private var session
    @State private var controller = WebController()

    var body: some View {
        WebViewHost(webView: controller.webView)
            .ignoresSafeArea(edges: .bottom)
            .overlay(alignment: .top) {
                if controller.isLoading {
                    ProgressView(value: controller.progress)
                        .progressViewStyle(.linear)
                }
            }
            .navigationTitle(destination.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("Back", systemImage: "chevron.backward") { controller.webView.goBack() }
                        .disabled(!controller.canGoBack)
                    Button("Reload", systemImage: "arrow.clockwise") { controller.webView.reload() }
                }
            }
            .task(id: destination) {
                controller.open(
                    destination,
                    baseURL: session.services.environment.baseURL,
                    apiKey: session.credentials.apiKey
                )
            }
            .sheet(item: $controller.downloaded) { file in
                ActivitySheet(items: [file.url])
            }
    }
}

struct DownloadedFile: Identifiable {
    let id = UUID()
    let url: URL
}

private struct WebViewHost: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

private struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

@MainActor
@Observable
final class WebController: NSObject {
    @ObservationIgnored let webView: WKWebView
    private(set) var progress = 0.0
    private(set) var isLoading = false
    private(set) var canGoBack = false
    var downloaded: DownloadedFile?

    @ObservationIgnored private var host: String?
    @ObservationIgnored private var opened: WebDestination?
    @ObservationIgnored private var observations: [NSKeyValueObservation] = []
    @ObservationIgnored private var downloads: [ObjectIdentifier: URL] = [:]

    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.websiteDataStore = .default()
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.allowsBackForwardNavigationGestures = true
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // WebKit reports these on the main thread.
        observations = [
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.progress = view.estimatedProgress }
            },
            webView.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.isLoading = view.isLoading }
            },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.canGoBack = view.canGoBack }
            },
        ]
    }

    func open(_ destination: WebDestination, baseURL: URL, apiKey: String) {
        guard opened != destination else { return }
        var components = URLComponents(
            url: baseURL.appending(path: "api/mobile-web/session"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [URLQueryItem(name: "next", value: destination.path)]
        guard let url = components?.url else { return }
        opened = destination
        host = baseURL.host()
        var request = URLRequest(url: url)
        // Sent on this first request only; the endpoint answers with a session cookie and a redirect.
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        webView.load(request)
    }

    fileprivate func isCapSite(_ url: URL) -> Bool {
        url.host() != nil && url.host() == host
    }

    /// Cap pages stay here; links to other sites, mail and phone open outside the app.
    fileprivate func openOutside(_ url: URL) {
        UIApplication.shared.open(url)
    }

    fileprivate func presenter() -> UIViewController? {
        var top = webView.window?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}

extension WebController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        if navigationAction.shouldPerformDownload { return .download }
        guard let url = navigationAction.request.url else { return .cancel }
        switch url.scheme?.lowercased() {
        case "http", "https":
            break
        case "about", "blob", "data":
            return .allow
        default:
            openOutside(url)
            return .cancel
        }
        // Redirects (sign-in, signed file links) are allowed wherever they go; a tapped link to another site
        // opens in Safari.
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if isMainFrame, navigationAction.navigationType == .linkActivated, !isCapSite(url) {
            openOutside(url)
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition")?
            .lowercased() ?? ""
        if !navigationResponse.canShowMIMEType || disposition.hasPrefix("attachment") {
            return .download
        }
        return .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
}

extension WebController: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let folder = FileManager.default.temporaryDirectory
            .appending(path: "web-downloads", directoryHint: .isDirectory)
            .appending(path: UUID().uuidString, directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            return nil
        }
        let name = suggestedFilename.isEmpty ? "download" : suggestedFilename
        let destination = folder.appending(path: name)
        downloads[ObjectIdentifier(download)] = destination
        return destination
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        downloaded = DownloadedFile(url: url)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
    }
}

extension WebController: WKUIDelegate {
    /// Pages that open a new window (target="_blank") load here when they are Cap pages.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isCapSite(url) {
                webView.load(navigationAction.request)
            } else {
                openOutside(url)
            }
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        guard let presenter = presenter() else { return }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in continuation.resume() })
            presenter.present(alert, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        guard let presenter = presenter() else { return false }
        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in continuation.resume(returning: false) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in continuation.resume(returning: true) })
            presenter.present(alert, animated: true)
        }
    }
}
