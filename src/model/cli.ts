// claude -p, headless, no tools, no settings, no session saved; structured output checked against a JSON schema.
import { spawn } from "node:child_process";
import { config } from "../config.js";

export function askCli(system: string, prompt: string, schema: object): Promise<unknown> {
  const args = [
    "-p",
    "--output-format", "json",
    "--model", config.model.includes("opus") ? "opus" : config.model,
    "--tools", "",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--system-prompt", system,
    "--json-schema", JSON.stringify(schema),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("claude CLI timed out")); }, 180_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out);
        if (r.is_error || r.subtype !== "success") return reject(new Error(`claude CLI error: ${String(r.result ?? err).slice(0, 300)}`));
        resolve(r.structured_output ?? JSON.parse(r.result));
      } catch {
        reject(new Error(`claude CLI exit ${code}: ${(err || out).slice(0, 300)}`));
      }
    });
    child.stdin.end(prompt);
  });
}
