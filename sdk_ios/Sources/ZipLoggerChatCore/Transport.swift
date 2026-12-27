import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

package struct Answer {
    /// 0: no answer came, or not all of it.
    package let status: Int, data: JSON?, retryAfterMs: Int?
    package init(status: Int, data: JSON? = nil, retryAfterMs: Int? = nil) { (self.status, self.data, self.retryAfterMs) = (status, data, retryAfterMs) }
    package var ok: Bool { (200..<300).contains(status) && data != nil }
    /// Refused, and asking again soon changes nothing.
    var refused: Bool { (400..<500).contains(status) && status != 429 }
}

/// Sends one request and answers exactly once, on the main thread.
@MainActor package protocol Transport: AnyObject {
    func send(_ request: URLRequest, _ done: @escaping @MainActor (_ status: Int, _ body: Data?, _ retryAfter: String?) -> Void)
    func close()
}

/// No cookies, no cache, 20 seconds, at most 2 MB of answer, and no redirects but of pictures, to https.
@MainActor package final class WebTransport: Transport {
    package static let timeout: TimeInterval = 20
    private let receiver = Receiver()
    private var session: URLSession?

    /// `agent`: by it the team sees that this is a phone, or a tablet. iOS itself names only the app.
    package init(agent: String? = nil) {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        if let agent { c.httpAdditionalHeaders = ["User-Agent": agent] }
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.timeoutIntervalForRequest = Self.timeout
        c.timeoutIntervalForResource = Self.timeout
        // On the main queue, so that everything of a request happens on the main thread.
        session = URLSession(configuration: c, delegate: receiver, delegateQueue: .main)
    }

    package func send(_ request: URLRequest, _ done: @escaping @MainActor (Int, Data?, String?) -> Void) {
        guard let task = session?.dataTask(with: request) else { done(0, nil, nil); return }
        receiver.running[task.taskIdentifier] = .init(done: done)
        task.resume()
    }

    /// A session lives until it is told to end.
    package func close() {
        session?.invalidateAndCancel()
        session = nil
    }
}

/// Collects the answers. Touched on the main thread only.
private final class Receiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Running { var body = Data(); var status = 0; var retryAfter: String?; var tooLarge = false; let done: @MainActor (Int, Data?, String?) -> Void }
    static let largest = 2 * 1_024 * 1_024
    var running: [Int: Running] = [:]

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(task.originalRequest?.httpMethod == "GET" && request.url?.scheme?.lowercased() == "https" ? request : nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let http = response as? HTTPURLResponse, tooLarge = response.expectedContentLength > Int64(Self.largest)
        running[dataTask.taskIdentifier]?.status = http?.statusCode ?? 0
        running[dataTask.taskIdentifier]?.retryAfter = http?.value(forHTTPHeaderField: "Retry-After")
        running[dataTask.taskIdentifier]?.tooLarge = tooLarge
        completionHandler(tooLarge ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = dataTask.taskIdentifier
        guard let have = running[id]?.body.count else { return }
        guard have + data.count <= Self.largest else {
            // Ended here, it can still be told as one that went well.
            running[id]?.tooLarge = true
            dataTask.cancel()
            return
        }
        running[id]?.body.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let r = running.removeValue(forKey: task.taskIdentifier) else { return }
        MainActor.assumeIsolated { if error == nil, !r.tooLarge { r.done(r.status, r.body, r.retryAfter) } else { r.done(0, nil, nil) } }
    }
}

/// ZipLogger's address and key, and how a call is made.
@MainActor package final class Service {
    package let base: URL, key: String
    private let transport: Transport

    /// nil when the address or the key cannot be one. http is for a server on the developer's own machine.
    package init?(endpoint: String, key: String, transport: Transport) {
        var text = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        while text.hasSuffix("/") { text.removeLast() }
        guard let base = ChatText.link(text), let host = base.host?.lowercased(), base.query == nil, base.fragment == nil,
              base.scheme?.lowercased() == "https" || ["localhost", "127.0.0.1", "10.0.2.2"].contains(host) else { return nil }
        let key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty, key.utf8.allSatisfy({ (33...126).contains($0) }) else { return nil }
        (self.base, self.key, self.transport) = (base, key, transport)
    }

    /// A short name of the workspace behind it.
    package var space: String { ChatText.fingerprint("\(base.absoluteString) \(key)") }

    package func post(_ path: String, _ body: [String: JSON], _ done: @escaping @MainActor (Answer) -> Void) {
        guard let url = URL(string: base.absoluteString + "/engage/v1" + path) else { done(Answer(status: 0)); return }
        var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: WebTransport.timeout)
        r.httpMethod = "POST"
        r.httpShouldHandleCookies = false
        r.setValue(key, forHTTPHeaderField: "X-Api-Key")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = Data(JSON.object(body).source.utf8)
        transport.send(r) { status, data, retryAfter in
            let wait = retryAfter.flatMap { Double($0.trimmingCharacters(in: .whitespaces)) }.map { min($0, 86_400) } ?? 0
            done(Answer(status: status, data: data.flatMap(JSON.parse), retryAfterMs: wait > 0 ? Int(wait * 1_000) : nil))
        }
    }

    /// The team's picture: https only, nothing of the workspace or the user in the request, and nil when anything is wrong.
    package func picture(_ url: URL, _ done: @escaping @MainActor (Data?) -> Void) {
        guard url.scheme?.lowercased() == "https" else { done(nil); return }
        var r = URLRequest(url: url, timeoutInterval: WebTransport.timeout)
        r.httpMethod = "GET"
        r.httpShouldHandleCookies = false
        transport.send(r) { status, data, _ in done(status == 200 ? data : nil) }
    }

    package func close() { transport.close() }
}

