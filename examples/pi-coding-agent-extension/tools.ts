/** Register the server's tool catalogue once per pi session. */
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { McpBridge } from "./lib/mcp-bridge.mjs";

export const TOOL_NAME_PREFIX = "openviking_";

export function registerMcpTools(pi: any, bridge: McpBridge): string[] {
  const validator = new AjvJsonSchemaValidator();
  // Set the first time the host calls `prepareArguments` (pi). From then on
  // execute() trusts the check that already ran on the model's raw arguments:
  // what it receives has been through pi's own normalization (coercion,
  // dropped optional nulls) and can fail a strict re-check it passed before.
  let hostPrepares = false;
  return bridge.state.tools.map((tool) => {
    const name = TOOL_NAME_PREFIX + tool.name;
    // MCP's wire type allows arbitrary JSON in schema keywords. AJV compiles
    // and checks the schema here before any tool can be registered or invoked.
    const validate = validator.getValidator(
      tool.inputSchema as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
    );
    const check = (args: unknown): void => {
      const result = validate(args);
      if (!result.valid) throw new Error("Invalid arguments for " + name + ": " + result.errorMessage);
    };
    pi.registerTool({
      name,
      label: "OpenViking " + tool.name,
      description: tool.description?.trim() || tool.title || "OpenViking " + tool.name,
      parameters: tool.inputSchema,
      // These tools are named in the system prompt and in the URI-guard hints,
      // so they have to be callable by name. omp defaults extension tools to
      // `"discoverable"` (and `tools.commands` mounts those as bash commands);
      // `"essential"` keeps them top-level. pi ignores the field.
      loadMode: "essential" as const,
      // pi calls this before it coerces values or drops optional null
      // properties, so it judges what the model actually wrote.
      prepareArguments(args: unknown) {
        hostPrepares = true;
        check(args);
        return args;
      },
      // omp has no `prepareArguments` hook and never calls it, so the check
      // runs here instead.
      async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) {
        if (!hostPrepares) check(params);
        return bridge.callTool(tool.name, params, { signal });
      },
    });
    return name;
  });
}
