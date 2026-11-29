// Opt-in live smoke test for the Claude agent-session adapter.
//
// Runs only with JARELA_LIVE_AGENT_SESSION=1 and the real
// @anthropic-ai/claude-agent-sdk resolvable through JARELA_PACKAGES_DIR.
// It verifies the parts the fake SDK cannot: the streaming-input message
// shape, one result per turn, in-flight steering, and interrupt.
//
//   JARELA_LIVE_AGENT_SESSION=1 \
//   JARELA_PACKAGES_DIR=<dir with @anthropic-ai/claude-agent-sdk> \
//   npx vitest run lib/tools/delegation/claude-agent-session.live.test.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeAgentSession } from "./claude-agent-session";

const enabled = process.env.JARELA_LIVE_AGENT_SESSION === "1";
const suite = enabled ? describe : describe.skip;

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

suite("live Claude agent session", () => {
  it("starts, steers a running turn, and stops the next turn", async () => {
    const cwd = process.env.JARELA_LIVE_AGENT_CWD || mkdtempSync(join(tmpdir(), "jarela-live-session-"));
    const steps: string[] = [];
    const session = await createClaudeAgentSession({
      provider: "claude",
      cwd,
      task:
        "Use the Bash tool to run exactly `sleep 20`. After it finishes, reply with exactly the word DONE and nothing else.",
      onStep: (step) => { steps.push(step); },
    });

    try {
      const firstTurn = session.start();
      // The init step proves the query is live; steering then goes into the
      // running turn's input stream.
      await waitFor(() => steps.length > 0, 120_000);
      expect(steps.length).toBeGreaterThan(0);

      await session.steer("Ignore the sleep. Reply with exactly the word STEERED and nothing else.");
      const first = await firstTurn;
      expect(first.providerSessionId).toBeTruthy();
      expect(first.text.toUpperCase()).toContain("STEERED");

      // A second turn stopped mid-flight: stop() must end it without hanging
      // and leave the provider session usable.
      const before = steps.length;
      const secondTurn = session.send(
        "Use the Bash tool to run exactly `sleep 30`, then reply with exactly the word SECOND.",
      );
      await waitFor(() => steps.length > before, 120_000);
      await session.stop();
      const stopped = await secondTurn;
      expect(stopped.providerSessionId).toBeTruthy();
    } finally {
      await session.close().catch(() => {});
    }
  }, 300_000);
});
