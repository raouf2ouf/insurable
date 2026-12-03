// Anthropic SDK backend, only when a key is provided (ANTHROPIC_API_KEY_UNDERWRITER). Structured output via one forced tool call.
import Anthropic from "@anthropic-ai/sdk";
import { config, need } from "../config.js";

export async function askApi(system: string, prompt: string, schema: object): Promise<unknown> {
  const client = new Anthropic({ apiKey: need("ANTHROPIC_API_KEY_UNDERWRITER") });
  const msg = await client.messages.create({
    model: config.model,
    max_tokens: 4096,
    system,
    messages: [{ role: "user", content: prompt }],
    tools: [{ name: "answer", description: "Return the answer as structured data.", input_schema: schema as Anthropic.Tool.InputSchema }],
    tool_choice: { type: "tool", name: "answer" },
  });
  const block = msg.content.find((b) => b.type === "tool_use");
  if (!block || block.type !== "tool_use") throw new Error("API returned no structured answer");
  return block.input;
}
