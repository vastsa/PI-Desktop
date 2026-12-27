import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeContext,
  validateToolArguments,
  type Api,
  type Model,
  type Tool,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as googleStreamSimple } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as googleInteractionsStreamSimple } from "@earendil-works/pi-ai/api/google-interactions";
import { convertTools, relaxRequiredRefLoops } from "@earendil-works/pi-ai/api/google-shared";
import { streamSimple as googleVertexStreamSimple } from "@earendil-works/pi-ai/api/google-vertex";
import { streamSimple as openAICompletionsStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as openAIResponsesStreamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import type { CommandShellOption } from "@pi-desktop/shared";

import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";

type SchemaObj = Record<string, unknown>;

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

const gemini3Provider: RuntimeProviderConfig = {
  id: "google",
  name: "Google Gemini",
  vendorKey: "google",
  apiStyle: "google_generative_ai",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  modelId: "gemini-3.1-pro-preview",
  apiKey: "AIza-test",
  authKind: "api_key",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
};

function makeTool(name: string, parameters: SchemaObj): Tool {
  return { name, description: `Synthetic tool ${name}`, parameters: parameters as Tool["parameters"] };
}

function makeCall(name: string, args: ToolCall["arguments"]): ToolCall {
  return { type: "toolCall", id: "call-1", name, arguments: args };
}

function makeModel<T extends Api>(api: T, id: string, baseUrl: string, provider = "test-provider"): Model<T> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl,
    reasoning: api === "google-generative-ai" || api === "google-vertex",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
}

function makeContext(tools: Tool[]): TranscriptContext {
  return normalizeContext({
    messages: [
      {
        role: "system",
        content: "You are a helpful assistant.",
        toolsAdded: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
        timestamp: 1,
      },
      { role: "user", content: "Say hello without calling any tool.", timestamp: 2 },
    ],
  });
}

function sseResponse(events: string[]): Response {
  return new Response(events.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function googleOkResponse(): Response {
  const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  return sseResponse([
    chunk({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, index: 0 }] }),
    chunk({
      candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
    }),
  ]);
}

function googleInteractionsOkResponse(): Response {
  const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  return sseResponse([
    chunk({ event_type: "interaction.completed", interaction: { id: "int-1", status: "completed" } }),
    "data: [DONE]\n\n",
  ]);
}

function openAICompletionsOkResponse(): Response {
  const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  return sseResponse([
    chunk({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o-mini",
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
    "data: [DONE]\n\n",
  ]);
}

function openAIResponsesOkResponse(): Response {
  const event = (name: string, body: unknown) => `event: ${name}\ndata: ${JSON.stringify(body)}\n\n`;
  return sseResponse([
    event("response.completed", {
      type: "response.completed",
      response: {
        id: "resp-1",
        status: "completed",
        model: "gpt-5",
        output: [],
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      },
    }),
  ]);
}

function anthropicOkResponse(): Response {
  const event = (name: string, body: unknown) => `event: ${name}\ndata: ${JSON.stringify(body)}\n\n`;
  return sseResponse([
    event("message_start", {
      type: "message_start",
      message: {
        id: "msg-1",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-4-5",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    }),
    event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    event("message_stop", { type: "message_stop" }),
  ]);
}

function indirectQueryFilterSchema(): SchemaObj {
  return {
    type: "object",
    properties: { query: { anyOf: [{ $ref: "#/$defs/Filter" }, { type: "null" }] } },
    $defs: {
      Filter: {
        anyOf: [
          {
            type: "object",
            additionalProperties: {
              anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { $ref: "#/$defs/Operator" }],
            },
          },
          {
            type: "object",
            properties: { and: { type: "array", items: { $ref: "#/$defs/Filter" } } },
          },
        ],
      },
      Operator: {
        type: "object",
        properties: {
          eq: { type: "string" },
          not: { anyOf: [{ $ref: "#/$defs/Filter" }, { type: "string" }] },
        },
        required: ["not"],
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Google tool schema wire contracts and local validator parity", () => {
  it("aligns RFC 6901 percent-encoded $ref handling with validateToolArguments", () => {
    for (const ref of ["#/%24defs%2FNode", "#%2F$defs%2FNode"]) {
      const schema: SchemaObj = {
        type: "object",
        properties: { root: { $ref: ref } },
        required: ["root"],
        $defs: {
          Node: {
            type: "object",
            properties: { name: { type: "string" }, child: { $ref: ref } },
            required: ["name", "child"],
          },
        },
      };
      const localTool = makeTool("encoded_cycle", schema);
      expect(() => validateToolArguments(localTool, makeCall("encoded_cycle", { root: { name: "leaf" } }))).toThrow(
        /child/,
      );

      const wireSchema = convertTools([localTool], false, true)?.[0]?.functionDeclarations[0]
        ?.parametersJsonSchema as SchemaObj;
      expect((wireSchema.$defs as Record<string, SchemaObj>).Node.required).toEqual(["name"]);
      expect(
        validateToolArguments(
          makeTool("encoded_cycle", wireSchema),
          makeCall("encoded_cycle", { root: { name: "leaf" } }),
        ),
      ).toEqual({ root: { name: "leaf" } });
    }
  });

  it("preserves nullable minItems>0 array-item exits so wire schema matches local validateToolArguments", () => {
    const nullableArraySchema: SchemaObj = {
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: {
        Node: {
          type: "object",
          properties: {
            children: {
              type: "array",
              minItems: 1,
              items: { anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] },
            },
          },
          required: ["children"],
        },
      },
    };
    const localTool = makeTool("nullable_array", nullableArraySchema);
    const wireSchema = convertTools([localTool], false, true)?.[0]?.functionDeclarations[0]
      ?.parametersJsonSchema as SchemaObj;
    const wireTool = makeTool("nullable_array", wireSchema);

    expect((wireSchema.$defs as Record<string, SchemaObj>).Node.required).toEqual(["children"]);
    expect(
      ((wireSchema.$defs as Record<string, SchemaObj>).Node.properties as Record<string, SchemaObj>).children.minItems,
    ).toBe(1);
    for (const tool of [localTool, wireTool]) {
      expect(validateToolArguments(tool, makeCall("nullable_array", { root: { children: [null] } }))).toEqual({
        root: { children: [null] },
      });
      expect(() => validateToolArguments(tool, makeCall("nullable_array", { root: {} }))).toThrow(/children/);
      expect(() => validateToolArguments(tool, makeCall("nullable_array", { root: { children: [] } }))).toThrow();
    }

    const mandatoryNonNullSchema: SchemaObj = {
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: {
        Node: {
          type: "object",
          properties: {
            children: { type: "array", minItems: 1, items: { $ref: "#/$defs/Node" } },
          },
          required: ["children"],
        },
      },
    };
    const nonNullWire = convertTools([makeTool("non_null_array", mandatoryNonNullSchema)], false, true)?.[0]
      ?.functionDeclarations[0]?.parametersJsonSchema as SchemaObj;
    expect((nonNullWire.$defs as Record<string, SchemaObj>).Node.required).toEqual([]);
  });

  it("matches validateToolArguments for unconstrained, boolean, neutral allOf, not, oneOf, and if/then/else exits", () => {
    const ref: SchemaObj = { $ref: "#/$defs/Node" };
    const makeSchema = (items: unknown): SchemaObj => ({
      type: "object",
      properties: { root: ref },
      required: ["root"],
      $defs: {
        Node: {
          type: "object",
          required: ["children"],
          properties: { children: { type: "array", minItems: 1, items } },
        },
      },
    });
    const toWire = (name: string, schema: SchemaObj): SchemaObj =>
      convertTools([makeTool(name, schema)], false, true)?.[0]?.functionDeclarations[0]?.parametersJsonSchema as SchemaObj;

    const preservedCases: [string, unknown][] = [
      ["anyOfEmptyObj", { anyOf: [ref, {}] }],
      ["allOfNullAndEmpty", { anyOf: [ref, { allOf: [{ type: "null" }, {}] }] }],
      ["booleanTrue", { anyOf: [ref, true] }],
      ["notFalse", { anyOf: [ref, { type: "null", not: false }] }],
      ["ifElseEmpty", { anyOf: [ref, { if: { type: "string" }, then: { type: "object" }, else: {} }] }],
    ];
    for (const [name, items] of preservedCases) {
      const localTool = makeTool(name, makeSchema(items));
      const wireSchema = toWire(name, localTool.parameters as SchemaObj);
      const wireTool = makeTool(name, wireSchema);
      expect((wireSchema.$defs as Record<string, SchemaObj>).Node.required, name).toEqual(["children"]);
      expect(
        ((wireSchema.$defs as Record<string, SchemaObj>).Node.properties as Record<string, SchemaObj>).children.minItems,
        name,
      ).toBe(1);
      for (const tool of [localTool, wireTool]) {
        expect(validateToolArguments(tool, makeCall(name, { root: { children: [null] } })), name).toEqual({
          root: { children: [null] },
        });
        expect(() => validateToolArguments(tool, makeCall(name, { root: {} })), name).toThrow(/children/);
      }
    }

    const relaxedCases: [string, unknown][] = [
      ["nullAndNotEmpty", { anyOf: [ref, { type: "null", not: {} }] }],
      ["nullAndNotTrue", { anyOf: [ref, { type: "null", not: true }] }],
      ["booleanFalse", { anyOf: [ref, false] }],
      ["oneOfEmptyAndNull", { anyOf: [ref, { oneOf: [{}, { type: "null" }] }] }],
      ["ifNullThenString", { anyOf: [ref, { if: { type: "null" }, then: { type: "string" } }] }],
      ["nullableTrueNotEmpty", { anyOf: [ref, { nullable: true, not: {} }] }],
    ];
    for (const [name, items] of relaxedCases) {
      const localTool = makeTool(name, makeSchema(items));
      expect(() => validateToolArguments(localTool, makeCall(name, { root: { children: [null] } })), name).toThrow();
      const wireSchema = toWire(name, localTool.parameters as SchemaObj);
      expect((wireSchema.$defs as Record<string, SchemaObj>).Node.required, name).toEqual([]);
    }
  });

  it("preserves MaybeNode oneOf + cyclic allOf nullable exit with validateToolArguments parity", () => {
    const schema: SchemaObj = {
      type: "object",
      required: ["next"],
      properties: { next: { $ref: "#/$defs/MaybeNode" } },
      $defs: {
        MaybeNode: {
          oneOf: [
            { allOf: [{ $ref: "#/$defs/MaybeNode" }, { type: "string" }] },
            { type: "null" },
          ],
        },
      },
    };
    const localTool = makeTool("maybe_node", schema);
    const wireSchema = convertTools([localTool], false, true)?.[0]?.functionDeclarations[0]
      ?.parametersJsonSchema as SchemaObj;
    const wireTool = makeTool("maybe_node", wireSchema);
    expect(wireSchema.required).toEqual(["next"]);
    expect(
      (((wireSchema.$defs as Record<string, SchemaObj>).MaybeNode.oneOf as SchemaObj[])[0].allOf as SchemaObj[])[0].$ref,
    ).toBeUndefined();
    expect(validateToolArguments(wireTool, makeCall("maybe_node", { next: null }))).toEqual({ next: null });
    expect(() => validateToolArguments(wireTool, makeCall("maybe_node", {}))).toThrow(/next/);
    // Upstream pi-schema overflows compiling localTool's unguarded oneOf->allOf self-ref directly.
    expect(() => validateToolArguments(localTool, makeCall("maybe_node", { next: null }))).toThrow(RangeError);
  });

  it("matches validateToolArguments for local $ref targets pointing to boolean schemas", () => {
    const ref: SchemaObj = { $ref: "#/$defs/Node" };
    const makeWithDefs = (defs: SchemaObj, items: unknown): SchemaObj => ({
      type: "object",
      properties: { root: ref },
      required: ["root"],
      $defs: {
        ...defs,
        Node: {
          type: "object",
          required: ["children"],
          properties: { children: { type: "array", minItems: 1, items } },
        },
      },
    });
    const toWire = (name: string, schema: SchemaObj): SchemaObj =>
      convertTools([makeTool(name, schema)], false, true)?.[0]?.functionDeclarations[0]?.parametersJsonSchema as SchemaObj;

    const preservedBooleanRefs: [string, SchemaObj, unknown][] = [
      ["refTrue", { Any: true }, { anyOf: [ref, { $ref: "#/$defs/Any" }] }],
      ["nestedRefTrue", { Inner: true, Outer: { $ref: "#/$defs/Inner" } }, { anyOf: [ref, { $ref: "#/$defs/Outer" }] }],
      ["notRefFalse", { Never: false }, { anyOf: [ref, { type: "null", not: { $ref: "#/$defs/Never" } }] }],
    ];
    for (const [name, defs, items] of preservedBooleanRefs) {
      const localTool = makeTool(name, makeWithDefs(defs, items));
      const wireSchema = toWire(name, localTool.parameters as SchemaObj);
      const wireTool = makeTool(name, wireSchema);
      expect((wireSchema.$defs as Record<string, SchemaObj>).Node.required, name).toEqual(["children"]);
      expect(
        ((wireSchema.$defs as Record<string, SchemaObj>).Node.properties as Record<string, SchemaObj>).children.minItems,
        name,
      ).toBe(1);
      for (const tool of [localTool, wireTool]) {
        expect(validateToolArguments(tool, makeCall(name, { root: { children: [null] } })), name).toEqual({
          root: { children: [null] },
        });
        expect(() => validateToolArguments(tool, makeCall(name, { root: {} })), name).toThrow(/children/);
      }
    }

    const relaxedBooleanRefs: [string, SchemaObj, unknown][] = [
      ["refFalse", { Never: false }, { anyOf: [ref, { $ref: "#/$defs/Never" }] }],
      ["nestedRefFalse", { Inner: false, Outer: { $ref: "#/$defs/Inner" } }, { anyOf: [ref, { $ref: "#/$defs/Outer" }] }],
      ["notRefTrue", { Any: true }, { anyOf: [ref, { type: "null", not: { $ref: "#/$defs/Any" } }] }],
    ];
    for (const [name, defs, items] of relaxedBooleanRefs) {
      const localTool = makeTool(name, makeWithDefs(defs, items));
      expect(() => validateToolArguments(localTool, makeCall(name, { root: { children: [null] } })), name).toThrow();
      const wireSchema = toWire(name, localTool.parameters as SchemaObj);
      expect((wireSchema.$defs as Record<string, SchemaObj>).Node.required, name).toEqual([]);
    }
  });

  it("relaxes outgoing wire schemas for google-generative-ai, google-vertex, google-interactions, and DesktopAgentRuntime while leaving non-Google providers unchanged", async () => {
    const queryTool = makeTool("search_items", indirectQueryFilterSchema());
    const context = makeContext([queryTool]);

    const capturedGoogle: SchemaObj[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      capturedGoogle.push(JSON.parse(String(init?.body)) as SchemaObj);
      return googleOkResponse();
    });

    await googleStreamSimple(
      makeModel("google-generative-ai", "gemini-3.1-pro-preview", "https://generativelanguage.googleapis.com/v1beta", "google"),
      context,
      { apiKey: "AIza-test" },
    ).result();
    await googleVertexStreamSimple(
      makeModel("google-vertex", "gemini-3.1-pro-preview", "https://us-central1-aiplatform.googleapis.com", "google-vertex"),
      context,
      { apiKey: "AIza-test" },
    ).result();

    expect(capturedGoogle).toHaveLength(2);
    for (const body of capturedGoogle) {
      const tools = body.tools as { functionDeclarations: { parametersJsonSchema: SchemaObj }[] }[];
      const defs = tools[0].functionDeclarations[0].parametersJsonSchema.$defs as Record<string, SchemaObj>;
      expect(defs.Operator.required).toEqual([]);
    }

    const interactionsNullableTool = makeTool("const_null_array", {
      type: "object",
      properties: { tree: { $ref: "#/$defs/Tree" } },
      $defs: {
        Tree: {
          type: "array",
          minItems: 1,
          items: { anyOf: [{ $ref: "#/$defs/Tree" }, { const: null }] },
        },
      },
    });
    const capturedInteractions: SchemaObj[] = [];
    await googleInteractionsStreamSimple(
      makeModel("google-interactions", "gemini-3.1-pro-preview", "https://example.invalid", "google-ai-ultra"),
      makeContext([queryTool, interactionsNullableTool]),
      {
        headers: { authorization: "Bearer test-token" },
        fetch: async (_url: unknown, init?: RequestInit) => {
          capturedInteractions.push(JSON.parse(String(init?.body)) as SchemaObj);
          return googleInteractionsOkResponse();
        },
      },
    ).result();
    expect(capturedInteractions).toHaveLength(1);
    const interactionTools = capturedInteractions[0].tools as { name: string; parameters: SchemaObj }[];
    expect((interactionTools[0].parameters.$defs as Record<string, SchemaObj>).Operator.required).toEqual([]);
    expect((interactionTools[1].parameters.$defs as Record<string, SchemaObj>).Tree.minItems).toBe(1);

    const capturedRuntime: SchemaObj[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      capturedRuntime.push(JSON.parse(String(init?.body)) as SchemaObj);
      return googleOkResponse();
    });
    const rawMcpSchema = indirectQueryFilterSchema();
    const runtime = new DesktopAgentRuntime({
      host: {
        call: vi.fn(async (method: string) => {
          if (method === "tools.fileBatchCapabilities" || method === "backgroundJobs.capabilities") {
            return { version: 1, supported: false };
          }
          return {};
        }),
        onNotification: vi.fn(() => () => {}),
      } as never,
      sessionId: "session-gemini-ref-loop",
      mode: "agent",
      provider: gemini3Provider,
      thinkingLevel: "high",
      commandShell,
      pluginTools: [
        {
          name: "mcp_demo_search",
          mcpServerId: "demo",
          description: "Search with recursive filter",
          parameters: rawMcpSchema,
        },
      ],
      history: [],
      onEvent: vi.fn(),
    });
    try {
      await runtime.prompt(
        {
          text: "Say hello without calling the search tool.",
          mcpServerIds: ["demo"],
          mcpToolNames: ["mcp_demo_search"],
        },
        undefined,
        "turn-1",
      );
      expect(capturedRuntime).toHaveLength(1);
      const decls = (
        capturedRuntime[0].tools as { functionDeclarations: { name: string; parametersJsonSchema: SchemaObj }[] }[]
      ).flatMap((group) => group.functionDeclarations);
      const mcpDecl = decls.find((decl) => decl.name === "mcp_demo_search");
      expect(mcpDecl).toBeDefined();
      expect((mcpDecl?.parametersJsonSchema.$defs as Record<string, SchemaObj>).Operator.required).toEqual([]);
      expect((rawMcpSchema.$defs as Record<string, SchemaObj>).Operator.required).toEqual(["not"]);

      const catalog = (runtime as unknown as { toolCatalog: Map<string, Tool> }).toolCatalog;
      const inMemoryDefs = (catalog.get("mcp_demo_search")?.parameters as SchemaObj).$defs as Record<string, SchemaObj>;
      expect(inMemoryDefs.Operator.required).toEqual(["not"]);
    } finally {
      await runtime.dispose();
    }

    const capturedCompletions: SchemaObj[] = [];
    const capturedResponses: SchemaObj[] = [];
    const capturedAnthropic: SchemaObj[] = [];
    await openAICompletionsStreamSimple(
      makeModel("openai-completions", "gpt-4o-mini", "https://api.openai.com/v1", "openai"),
      context,
      {
        apiKey: "sk-test",
        fetch: async (_url: unknown, init?: RequestInit) => {
          capturedCompletions.push(JSON.parse(String(init?.body)) as SchemaObj);
          return openAICompletionsOkResponse();
        },
      },
    ).result();
    await openAIResponsesStreamSimple(
      makeModel("openai-responses", "gpt-5", "https://api.openai.com/v1", "openai"),
      context,
      {
        apiKey: "sk-test",
        fetch: async (_url: unknown, init?: RequestInit) => {
          capturedResponses.push(JSON.parse(String(init?.body)) as SchemaObj);
          return openAIResponsesOkResponse();
        },
      },
    ).result();
    await anthropicStreamSimple(
      makeModel("anthropic-messages", "claude-sonnet-4-5", "https://api.anthropic.com", "anthropic"),
      context,
      {
        apiKey: "sk-ant-test",
        fetch: async (_url: unknown, init?: RequestInit) => {
          capturedAnthropic.push(JSON.parse(String(init?.body)) as SchemaObj);
          return anthropicOkResponse();
        },
      },
    ).result();

    expect(
      ((capturedCompletions[0].tools as { function: { parameters: SchemaObj } }[])[0].function.parameters.$defs as Record<string, SchemaObj>).Operator.required,
    ).toEqual(["not"]);
    expect(
      ((capturedResponses[0].tools as { parameters: SchemaObj }[])[0].parameters.$defs as Record<string, SchemaObj>).Operator.required,
    ).toEqual(["not"]);
    expect(
      ((capturedAnthropic[0].tools as { input_schema: SchemaObj }[])[0].input_schema.$defs as Record<string, SchemaObj>).Operator.required,
    ).toEqual(["not"]);
  });

  it("propagates required owners across $ref into branch combinators without leaking to optional or nullable cases", () => {
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === "object") {
        Object.freeze(value);
        for (const child of Object.values(value as SchemaObj)) deepFreeze(child);
      }
      return value;
    };
    const toWire = (name: string, schema: SchemaObj): SchemaObj =>
      convertTools([makeTool(name, schema)], false, true)?.[0]?.functionDeclarations[0]?.parametersJsonSchema as SchemaObj;
    const defOf = (schema: SchemaObj, key: string): SchemaObj => (schema.$defs as Record<string, SchemaObj>)[key];

    const branchShapes = (childSchema: SchemaObj): Record<string, SchemaObj> => ({
      anyOf: { anyOf: [{ properties: { child: childSchema } }] },
      oneOf: { oneOf: [{ properties: { child: childSchema } }] },
      ifThen: { if: { type: "object" }, then: { properties: { child: childSchema } } },
      ifElse: { if: { type: "string" }, else: { properties: { child: childSchema } } },
      dependentSchemas: { dependentSchemas: { child: { properties: { child: childSchema } } } },
      dependencies: { dependencies: { child: { properties: { child: childSchema } } } },
    });

    const nodeRef: SchemaObj = { $ref: "#/$defs/Node" };
    for (const [kind, shape] of Object.entries(branchShapes(nodeRef))) {
      for (const req of [["child"], ["name", "child"]]) {
        const expected = req.filter((name) => name !== "child");
        const refSchema = deepFreeze({
          type: "object",
          properties: { root: nodeRef },
          required: ["root"],
          $defs: { Node: { type: "object", required: req, $ref: "#/$defs/Shape" }, Shape: shape },
        });
        const inlineSchema = deepFreeze({
          type: "object",
          properties: { root: nodeRef },
          required: ["root"],
          $defs: { Node: { type: "object", required: req, ...shape } },
        });
        const refSnap = structuredClone(refSchema);
        const inlineSnap = structuredClone(inlineSchema);
        const refWire = toWire(`ref_${kind}`, refSchema);
        const inlineWire = toWire(`inline_${kind}`, inlineSchema);
        expect(defOf(refWire, "Node").required, `${kind} ${req.join(",")}`).toEqual(expected);
        expect(defOf(inlineWire, "Node").required, `${kind} inline ${req.join(",")}`).toEqual(expected);
        expect(relaxRequiredRefLoops(refWire), `${kind} idempotent`).toBe(refWire);
        expect(refSchema, `${kind} caller immutable`).toEqual(refSnap);
        expect(inlineSchema, `${kind} inline caller immutable`).toEqual(inlineSnap);
      }
    }

    // String-array Draft-07 dependencies and if-only schemas without then/else must not relax.
    for (const [name, shape] of [
      ["depStringArray", { dependencies: { child: ["name"] }, properties: { child: { type: "string" }, name: nodeRef } }],
      ["ifOnly", { if: { properties: { child: nodeRef } } }],
    ] as [string, SchemaObj][]) {
      const schema = deepFreeze({
        type: "object",
        properties: { root: nodeRef },
        required: ["root"],
        $defs: { Node: { type: "object", required: ["child"], $ref: "#/$defs/Shape" }, Shape: shape },
      });
      expect(toWire(name, schema), name).toEqual(schema);
    }

    // Multi-hop $ref + allOf + nested branches, and both outer and inner branches requiring "child".
    const multiHop = deepFreeze({
      type: "object",
      properties: { root: nodeRef },
      required: ["root"],
      $defs: {
        Node: { type: "object", allOf: [{ $ref: "#/$defs/A" }, { required: ["name", "child"] }] },
        A: { anyOf: [{ $ref: "#/$defs/B" }] },
        B: { if: { type: "object" }, then: { properties: { name: { type: "string" }, child: nodeRef } } },
      },
    });
    const multiHopWire = toWire("multi_hop_ref_branch", multiHop);
    expect((defOf(multiHopWire, "Node").allOf as SchemaObj[])[1].required).toEqual(["name"]);
    expect(relaxRequiredRefLoops(multiHopWire)).toBe(multiHopWire);

    const bothRequire = deepFreeze({
      type: "object",
      properties: { root: nodeRef },
      required: ["root"],
      $defs: {
        Node: { type: "object", required: ["child"], $ref: "#/$defs/Shape" },
        Shape: { anyOf: [{ required: ["child"], properties: { child: nodeRef } }] },
      },
    });
    const bothWire = toWire("both_outer_inner_require", bothRequire);
    expect(defOf(bothWire, "Node").required).toEqual([]);
    expect((defOf(bothWire, "Shape").anyOf as SchemaObj[])[0].required).toEqual([]);
    expect(relaxRequiredRefLoops(bothWire)).toBe(bothWire);

    // Optional sibling, shared-$defs, nested optional wrapper, and self-referencing Shape isolation controls.
    const unchangedControls: Record<string, SchemaObj> = {
      optionalSiblingCaller: {
        type: "object",
        properties: { req: { $ref: "#/$defs/ReqNode" }, opt: { $ref: "#/$defs/OptNode" } },
        $defs: {
          ReqNode: { type: "object", required: ["child"], $ref: "#/$defs/Shape" },
          OptNode: { type: "object", $ref: "#/$defs/Shape" },
          Shape: { anyOf: [{ properties: { child: { $ref: "#/$defs/OptNode" } } }] },
        },
      },
      optionalSiblingProperty: {
        type: "object",
        properties: { root: nodeRef },
        $defs: {
          Node: { type: "object", required: ["name"], $ref: "#/$defs/Shape" },
          Shape: { anyOf: [{ properties: { name: { type: "string" }, child: nodeRef } }] },
        },
      },
      nestedOptionalWrapper: {
        type: "object",
        properties: { root: nodeRef },
        $defs: {
          Node: { type: "object", required: ["child"], $ref: "#/$defs/Shape" },
          Shape: { anyOf: [{ properties: { wrapper: { type: "object", properties: { child: nodeRef } } } }] },
        },
      },
      selfRefShape: {
        type: "object",
        properties: { root: nodeRef },
        $defs: {
          Node: { type: "object", required: ["child"], $ref: "#/$defs/Shape" },
          Shape: { anyOf: [{ properties: { child: { $ref: "#/$defs/Shape" } } }] },
        },
      },
    };
    for (const [name, schema] of Object.entries(unchangedControls)) {
      const frozen = deepFreeze(schema);
      expect(toWire(name, frozen), name).toEqual(frozen);
    }

    const sharedCyclicAndSafe = deepFreeze({
      type: "object",
      properties: { cyclic: { $ref: "#/$defs/Cyclic" }, safe: { $ref: "#/$defs/Safe" } },
      $defs: {
        Cyclic: { type: "object", required: ["child", "label"], $ref: "#/$defs/Shape" },
        Safe: { type: "object", required: ["child", "label"], $ref: "#/$defs/Shape" },
        Shape: { anyOf: [{ properties: { child: { $ref: "#/$defs/Cyclic" }, label: { type: "string" } } }] },
      },
    });
    const sharedWire = toWire("shared_cyclic_safe", sharedCyclicAndSafe);
    expect(defOf(sharedWire, "Cyclic").required).toEqual(["label"]);
    expect(defOf(sharedWire, "Safe").required).toEqual(["child", "label"]);
    expect(relaxRequiredRefLoops(sharedWire)).toBe(sharedWire);

    // Nullable controls across all four review branch forms with validateToolArguments parity.
    const nullableChild: SchemaObj = { anyOf: [nodeRef, { type: "null" }] };
    const nullableShapes = branchShapes(nullableChild);
    for (const kind of ["anyOf", "oneOf", "ifThen", "dependentSchemas"] as const) {
      const schema = deepFreeze({
        type: "object",
        properties: { root: nodeRef },
        required: ["root"],
        $defs: { Node: { type: "object", required: ["child"], $ref: "#/$defs/Shape" }, Shape: nullableShapes[kind] },
      });
      const wireSchema = toWire(`nullable_${kind}`, schema);
      expect(wireSchema, kind).toEqual(schema);
      const wireTool = makeTool(`nullable_${kind}`, wireSchema);
      expect(validateToolArguments(wireTool, makeCall(`nullable_${kind}`, { root: { child: null } })), kind).toEqual({
        root: { child: null },
      });
      expect(() => validateToolArguments(wireTool, makeCall(`nullable_${kind}`, { root: {} })), kind).toThrow(/child/);
    }
  });
});
