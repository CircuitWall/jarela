import Foundation
import Observation

/// One conversation: loads it, sends, steers and aborts, and streams the reply.
///
/// `send` returns as soon as the server has accepted the message; the reply streams in a
/// background task. Read `turn` for the live reply and `messages` for what is saved.
@MainActor
@Observable
public final class ChatController {
    public let agent: Agent
    public private(set) var threadID: String?
    public private(set) var messages: [ChatMessage] = []
    public private(set) var hasMoreHistory = false
    /// The reply being streamed, `nil` when idle.
    public private(set) var turn: ChatTurnState?
    public private(set) var isRunning = false
    /// Why the last turn failed (provider error, no model, timeout...), until the next send.
    public private(set) var failure: StreamErrorInfo?
    public private(set) var error: JarelaError?
    /// Set when the server answered 423; the screen asks for the PIN, then calls `unlock`.
    public private(set) var lock: LockKind?

    @ObservationIgnored private let client: JarelaClient
    @ObservationIgnored private var turnTask: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var isSubmitting = false
    @ObservationIgnored private var steeredDuringPass = false

    public init(agent: Agent, client: JarelaClient) {
        self.agent = agent
        self.client = client
    }

    // MARK: Loading

    /// Loads the conversation. When a reply is already streaming (another device, a scheduled task),
    /// attaches to it.
    public func load() async {
        error = nil
        do {
            let id: String
            if let known = threadID {
                id = known
            } else {
                id = try await client.thread(forAgent: agent.id).threadID
                threadID = id
            }
            let detail = try await client.threadDetail(id)
            apply(detail)
            lock = nil
            if detail.activity?.busy == true, !isRunning { startTurn() }
        } catch {
            handle(error)
        }
    }

    private func apply(_ detail: ThreadDetail) {
        messages = detail.messages
        hasMoreHistory = detail.hasMore
    }

    private func reloadMessages() async {
        guard let id = threadID else { return }
        do { apply(try await client.threadDetail(id)) } catch { handle(error) }
    }

    // MARK: Sending

    /// Sends a message: a new turn when idle, a steering message while a reply streams (ADR-0080).
    /// Returns `false` when it was not accepted; the caller keeps the text so nothing is lost.
    public func send(_ text: String) async -> Bool {
        let message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty, !isSubmitting else { return false }
        isSubmitting = true
        defer { isSubmitting = false }
        error = nil
        failure = nil

        if threadID == nil { await load() }
        guard let id = threadID else { return false }

        let bubble = ChatMessage(id: "local-\(UUID().uuidString)", seq: (messages.last?.seq ?? 0) + 1, role: "user", content: message)
        messages.append(bubble)
        do {
            if isRunning {
                switch try await client.steer(threadID: id, message: message) {
                case .steered, .duplicate:
                    steeredDuringPass = true
                    return true
                case .noActiveRun:
                    break // the reply finished meanwhile: fall through to a normal turn
                }
            }
            _ = try await client.submitRun(threadID: id, message: message)
            startTurn()
            return true
        } catch {
            messages.removeAll { $0.id == bubble.id }
            handle(error)
            return false
        }
    }

    /// `DELETE /run`: stops the reply on the server. The stream then ends with an `error`/`done`.
    public func abort() async {
        guard let id = threadID else { return }
        do { _ = try await client.abort(threadID: id) } catch { handle(error) }
    }

    /// Cancels streaming locally (the screen went away). The reply keeps running on the host.
    public func stop() {
        generation += 1
        turnTask?.cancel()
        turnTask = nil
        isRunning = false
        turn = nil
    }

    /// Suspends until the current turn, including any steering continuation, has finished.
    public func waitForTurn() async {
        await turnTask?.value
    }

    public func unlock(pin: String) async throws {
        switch lock {
        case .masterKey?: try await client.unlock(pin: pin)
        case .screen?: try await client.verifyPin(pin)
        case nil: return
        }
        lock = nil
    }

    public func clearError() { error = nil }

    // MARK: Streaming

    private func startTurn() {
        generation += 1
        let mine = generation
        turnTask?.cancel()
        isRunning = true
        turn = ChatTurnState()
        steeredDuringPass = false
        turnTask = Task { [weak self] in await self?.runTurn(generation: mine) }
    }

    private func runTurn(generation mine: Int) async {
        guard let id = threadID else { return }
        var awaitContinuation = false
        var passes = 0
        passLoop: while true {
            passes += 1
            steeredDuringPass = false
            do {
                for try await chunk in client.runStream(threadID: id, awaitContinuation: awaitContinuation) {
                    guard mine == generation else { return }
                    turn?.apply(chunk)
                }
            } catch is CancellationError {
                break passLoop
            } catch {
                if mine == generation { handle(error) }
                break passLoop
            }
            guard mine == generation, !Task.isCancelled else { return }
            if case .failed(let info)? = turn?.outcome { failure = info }
            await reloadMessages()
            // A steering message sent late may start a follow-up run; look for it once or twice.
            guard steeredDuringPass, failure == nil, passes < 3 else { break passLoop }
            turn = ChatTurnState()
            awaitContinuation = true
        }
        guard mine == generation else { return }
        if error != nil || failure != nil { await reloadMessages() }
        isRunning = false
        turn = nil
    }

    private func handle(_ error: Error) {
        if let jarela = error as? JarelaError {
            if case .locked(let kind) = jarela { lock = kind } else { self.error = jarela }
        } else if !(error is CancellationError) {
            self.error = .transport(error.localizedDescription)
        }
    }
}
