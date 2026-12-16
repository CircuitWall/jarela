import JarelaKit
import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var app
    let agent: Agent
    @State private var controller: ChatController?
    @State private var draft = ""

    var body: some View {
        Group {
            if let controller {
                content(controller)
            } else {
                ProgressView()
            }
        }
        .navigationTitle(agent.name)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            guard let client = app.client else { return }
            let controller = ChatController(agent: agent, client: client)
            self.controller = controller
            await controller.load()
            app.visibleThreadID = controller.threadID
        }
        .onDisappear {
            app.visibleThreadID = nil
            controller?.stop()
        }
    }

    @ViewBuilder
    private func content(_ controller: ChatController) -> some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        ForEach(controller.messages) { MessageBubble(message: $0) }
                        if let turn = controller.turn { StreamingBubble(turn: turn) }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding()
                }
                .onChange(of: controller.messages.count) { _, _ in proxy.scrollTo("bottom") }
                .onChange(of: controller.turn) { _, _ in proxy.scrollTo("bottom") }
            }
            banners(controller)
            composer(controller)
        }
        .sheet(item: Binding(get: { controller.lock.map(LockItem.init) }, set: { _ in })) { item in
            PINSheet(kind: item.kind) { pin in
                try await controller.unlock(pin: pin)
                await controller.load()
            }
        }
    }

    @ViewBuilder
    private func banners(_ controller: ChatController) -> some View {
        if let failure = controller.failure {
            Text(failure.message).font(.footnote).foregroundStyle(.white)
                .padding(8).frame(maxWidth: .infinity, alignment: .leading).background(.red)
        } else if let error = controller.error {
            Text(error.errorDescription ?? "Something went wrong.").font(.footnote).foregroundStyle(.white)
                .padding(8).frame(maxWidth: .infinity, alignment: .leading).background(.orange)
        }
    }

    private func composer(_ controller: ChatController) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(controller.isRunning ? "Steer the reply…" : "Message", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .textFieldStyle(.roundedBorder)
            if controller.isRunning {
                Button { Task { await controller.abort() } } label: {
                    Image(systemName: "stop.circle.fill").font(.title2)
                }
                .accessibilityLabel("Stop")
            }
            Button {
                let text = draft
                draft = ""
                Task { if await !controller.send(text) { draft = text } }
            } label: {
                Image(systemName: "arrow.up.circle.fill").font(.title2)
            }
            .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel(controller.isRunning ? "Steer" : "Send")
        }
        .padding(8)
        .background(.bar)
    }
}

private struct MessageBubble: View {
    let message: ChatMessage

    var body: some View {
        let isUser = message.role == "user"
        VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
            if let tools = message.toolEvents, !tools.isEmpty {
                let names = tools.filter { $0.phase == .call }.map(\.name)
                Label(names.joined(separator: ", "), systemImage: "wrench.and.screwdriver")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Text(markdown(message.content))
                .padding(10)
                .background(background(isUser: isUser), in: RoundedRectangle(cornerRadius: 14))
                .foregroundStyle(isUser ? Color.white : Color.primary)
                .textSelection(.enabled)
            if let reason = message.statusReason, message.transcriptStatus != .completed {
                Text(reason).font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }

    private func background(isUser: Bool) -> Color {
        if message.category == "run_error" || message.transcriptStatus == .failed { return Color.red.opacity(0.15) }
        return isUser ? .accentColor : Color(.secondarySystemBackground)
    }
}

private struct StreamingBubble: View {
    let turn: ChatTurnState

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !turn.thinking.isEmpty {
                DisclosureGroup("Thinking") {
                    Text(turn.thinking).font(.footnote).foregroundStyle(.secondary)
                }
                .font(.caption)
            }
            ForEach(turn.tools) { tool in
                HStack(alignment: .top, spacing: 6) {
                    if tool.state == .running { ProgressView().controlSize(.mini) }
                    else { Image(systemName: "checkmark.circle").foregroundStyle(.green).font(.caption) }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(tool.name).font(.caption.bold())
                        if let arguments = tool.arguments {
                            Text(arguments.summary(limit: 80)).font(.caption2).foregroundStyle(.secondary)
                        }
                        if tool.state == .running, let progress = tool.progress.last {
                            Text(progress).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if !turn.text.isEmpty {
                Text(markdown(turn.text))
                    .padding(10)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
            } else if let status = turn.statusLabel {
                Text(status).font(.footnote).foregroundStyle(.secondary)
            }
            if let notice = turn.recoveryNotice {
                Text(notice).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private func markdown(_ text: String) -> AttributedString {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
}
