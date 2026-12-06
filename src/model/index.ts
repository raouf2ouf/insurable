// The model behind one small interface: ask for a JSON object that matches a schema, get it back validated.
// Two backends: "cli" runs the claude CLI headless on Raouf's subscription (default); "api" uses the Anthropic SDK with a key.
import { z } from "zod";
import { zodToJsonSchema } from "./schema.js";
import { config } from "../config.js";
import { askCli } from "./cli.js";
import { askApi } from "./api.js";
import { spendModelCall } from "../public.js";

export interface ModelCall<T extends z.ZodTypeAny> {
  /** what the call is for, for the log */
  purpose: string;
  system: string;
  prompt: string;
  schema: T;
}

export interface ModelResult<T> {
  value: T;
  ms: number;
  backend: "cli" | "api";
  model: string;
}

export async function ask<T extends z.ZodTypeAny>(call: ModelCall<T>): Promise<ModelResult<z.infer<T>>> {
  const json = zodToJsonSchema(call.schema);
  spendModelCall(); // public site: counted against the day's budget before the call, refused when it is spent
  const t0 = Date.now();
  const raw = config.modelBackend === "api" ? await askApi(call.system, call.prompt, json) : await askCli(call.system, call.prompt, json);
  const parsed = call.schema.safeParse(raw);
  if (!parsed.success) throw new Error(`model output failed validation (${call.purpose}): ${parsed.error.message.slice(0, 400)}`);
  return { value: parsed.data, ms: Date.now() - t0, backend: config.modelBackend, model: config.model };
}
