import XCTest
@testable import Photoframe

/// The invite-code parts of the API client, against a stubbed URLSession.
final class PeopleAPITests: XCTestCase {
    private var api: PhotoframeAPI!

    override func setUp() {
        StubProtocol.reset()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        api = PhotoframeAPI(
            credentials: ServerCredentials(serverURL: URL(string: "http://127.0.0.1:8787")!, password: "ABCD-EFGH-JKMN"),
            session: URLSession(configuration: config))
    }

    private let personJSON = """
    {"id":"0123456789abcdef0123456789abcdef","name":"Grandma","createdAt":1764000000000,
     "codeCreatedAt":1764000000000,"lastUsedAt":null,"revoked":false}
    """

    func testListsPeople() async throws {
        StubProtocol.respond(200, #"{"people":[\#(personJSON)]}"#)
        let people = try await api.people()
        XCTAssertEqual(people.map(\.name), ["Grandma"])
        XCTAssertNil(people[0].lastUsedDate)
        XCTAssertFalse(people[0].revoked)
        let req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertEqual(req.url?.path, "/api/people")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer ABCD-EFGH-JKMN")
    }

    func testAddPersonSendsNameAndReturnsCode() async throws {
        StubProtocol.respond(201, #"{"person":\#(personJSON),"code":"WXYZ-2345-6789"}"#)
        let issued = try await api.addPerson(name: "Grandma")
        XCTAssertEqual(issued.code, "WXYZ-2345-6789")
        XCTAssertEqual(issued.person.name, "Grandma")
        let req = try XCTUnwrap(StubProtocol.lastRequest)
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.path, "/api/people")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let body = try JSONDecoder().decode([String: String].self, from: try XCTUnwrap(StubProtocol.lastBody))
        XCTAssertEqual(body, ["name": "Grandma"])
    }

    func testReissueAndRevokePaths() async throws {
        StubProtocol.respond(200, #"{"person":\#(personJSON),"code":"WXYZ-2345-6789"}"#)
        _ = try await api.reissueCode(personID: "0123456789abcdef0123456789abcdef")
        XCTAssertEqual(StubProtocol.lastRequest?.url?.path, "/api/people/0123456789abcdef0123456789abcdef/reissue")
        XCTAssertEqual(StubProtocol.lastRequest?.httpMethod, "POST")

        StubProtocol.respond(200, #"{"person":\#(personJSON.replacingOccurrences(of: "\"revoked\":false", with: "\"revoked\":true"))}"#)
        let revoked = try await api.revoke(personID: "0123456789abcdef0123456789abcdef")
        XCTAssertTrue(revoked.revoked)
        XCTAssertEqual(StubProtocol.lastRequest?.url?.path, "/api/people/0123456789abcdef0123456789abcdef/revoke")
    }

    func testTooManyAttemptsUsesRetryAfter() async throws {
        StubProtocol.respond(429, #"{"error":"Too many attempts. Try again in 15 minutes.","retryAfter":900}"#,
                             headers: ["Retry-After": "61"])
        do {
            _ = try await api.state()
            XCTFail("expected an error")
        } catch let error as APIError {
            XCTAssertEqual(error, .tooManyAttempts(retryAfter: 61))
            XCTAssertEqual(error.localizedDescription, "Too many attempts. Try again in 2 minutes.")
        }
        XCTAssertEqual(APIError.tooManyAttempts(retryAfter: 60).localizedDescription, "Too many attempts. Try again in 1 minute.")
        XCTAssertEqual(APIError.tooManyAttempts(retryAfter: nil).localizedDescription, "Too many attempts. Try again in 15 minutes.")
    }

    func testForbiddenShowsServerMessage() async throws {
        StubProtocol.respond(403, #"{"error":"Only the owner can manage people."}"#)
        do {
            _ = try await api.people()
            XCTFail("expected an error")
        } catch let error as APIError {
            XCTAssertEqual(error, .server("Only the owner can manage people."))
        }
    }

    func testUnauthorizedMentionsInviteCodes() {
        XCTAssertEqual(APIError.unauthorized.localizedDescription, "That password or invite code was not accepted.")
    }

    func testDecodesRoleAndAddedBy() throws {
        let json = """
        {"me":{"role":"person","name":"Grandma"},
         "settings":{"orientation":"landscape","flip":false,"checkMinutes":30,"rotateMinutes":1440,"order":"sequential"},
         "frame":null,"currentId":null,"nextId":null,
         "photos":[{"id":"a","createdAt":1,"caption":"","source":"web","shownCount":0,"lastShownAt":null,"addedBy":"Grandma"},
                   {"id":"b","createdAt":1,"caption":"","source":"web","shownCount":0,"lastShownAt":null,"addedBy":null}]}
        """
        let state = try JSONDecoder().decode(LibraryState.self, from: Data(json.utf8))
        XCTAssertEqual(state.me, Me(role: .person, name: "Grandma"))
        XCTAssertFalse(state.isOwner)
        XCTAssertEqual(state.photos.map(\.addedBy), ["Grandma", nil])
    }

    func testOlderServerWithoutRoleCountsAsOwner() throws {
        let json = """
        {"settings":{"orientation":"landscape","flip":false,"checkMinutes":30,"rotateMinutes":1440,"order":"sequential"},
         "frame":null,"currentId":null,"nextId":null,"photos":[]}
        """
        let state = try JSONDecoder().decode(LibraryState.self, from: Data(json.utf8))
        XCTAssertNil(state.me)
        XCTAssertTrue(state.isOwner)
    }
}

/// Answers every request with one canned response and remembers the request.
final class StubProtocol: URLProtocol {
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var body = Data()
    nonisolated(unsafe) static var headers: [String: String] = [:]
    nonisolated(unsafe) static var lastRequest: URLRequest?
    nonisolated(unsafe) static var lastBody: Data?

    static func reset() {
        status = 200
        body = Data()
        headers = [:]
        lastRequest = nil
        lastBody = nil
    }

    static func respond(_ status: Int, _ body: String, headers: [String: String] = [:]) {
        self.status = status
        self.body = Data(body.utf8)
        self.headers = headers.merging(["Content-Type": "application/json"]) { a, _ in a }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lastRequest = request
        Self.lastBody = request.httpBody ?? request.httpBodyStream.map(Self.read)
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: "HTTP/1.1",
                                       headerFields: Self.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Self.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func read(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }
}
