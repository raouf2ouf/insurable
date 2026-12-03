import { z } from "zod";
import { zodToJsonSchema as convert } from "zod-to-json-schema";

/** A plain JSON Schema (no $ref) for the CLI's --json-schema and the API's tool input. */
export function zodToJsonSchema(schema: z.ZodTypeAny): object {
  const { $schema, ...rest } = convert(schema, { $refStrategy: "none", target: "jsonSchema7" }) as Record<string, unknown>;
  void $schema;
  return rest;
}
