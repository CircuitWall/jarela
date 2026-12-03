import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { RunnableConfig } from "@langchain/core/runnables";

export const myTool = tool(
  async (
    { input, options },
    _runManager?: unknown,
    config?: RunnableConfig,
  ) => {
    const trimmed = input.trim();
    if (!trimmed) throw new Error("input is required and must be non-empty");

    void config;

    const result = { result: `Processed: ${trimmed}`, options };
    return JSON.stringify(result);
  },
  {
    name: "my_tool",
    description: "One-line description of what this tool does and when the agent should use it.",
    schema: z.object({
      input: z.string().describe("The main input for this tool."),
      options: z.record(z.string(), z.unknown()).optional().describe("Optional configuration key/value pairs."),
    }),
  },
);

// ADR-0038
