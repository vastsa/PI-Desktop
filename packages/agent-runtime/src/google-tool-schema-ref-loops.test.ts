import { describe, expect, it } from "vitest";
import type { Tool } from "@earendil-works/pi-ai";
import { convertTools, relaxRequiredRefLoops } from "@earendil-works/pi-ai/api/google-shared";

type SchemaObj = Record<string, unknown>;

function makeTool(name: string, parameters: SchemaObj): Tool {
  return { name, description: `Synthetic tool ${name}`, parameters: parameters as Tool["parameters"] };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as SchemaObj)) deepFreeze(child);
  }
  return value;
}

function declaredSchema(schema: SchemaObj, name = "tool"): SchemaObj {
  const converted = convertTools([makeTool(name, schema)], false, true);
  return converted?.[0]?.functionDeclarations[0]?.parametersJsonSchema as SchemaObj;
}

function defOf(schema: SchemaObj, name: string, container = "$defs"): SchemaObj {
  return (schema[container] as Record<string, SchemaObj>)[name];
}

function propOf(schema: SchemaObj, name: string): SchemaObj {
  return (schema.properties as Record<string, SchemaObj>)[name];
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

describe("Google tool schema required-only $ref loop relaxation", () => {
  it("breaks direct self-recursion by dropping only the back-edge property from required without mutating input", () => {
    const schema = deepFreeze({
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: {
        Node: {
          type: "object",
          properties: { name: { type: "string" }, child: { $ref: "#/$defs/Node" } },
          required: ["name", "child"],
        },
      },
    });
    const snapshot = structuredClone(schema);
    const out = declaredSchema(schema, "tree_walk");

    expect(out.required).toEqual(["root"]);
    expect(defOf(out, "Node").required).toEqual(["name"]);
    expect(defOf(out, "Node").properties).toEqual(defOf(snapshot, "Node").properties);
    expect(schema).toEqual(snapshot);
  });

  it("breaks indirect recursion through anyOf + additionalProperties + nested required properties", () => {
    const schema = deepFreeze(indirectQueryFilterSchema());
    const snapshot = structuredClone(schema);
    const out = declaredSchema(schema, "search_items");

    expect(defOf(out, "Operator").required).toEqual([]);
    expect(defOf(out, "Operator").properties).toEqual(defOf(snapshot, "Operator").properties);
    expect(defOf(out, "Filter")).toEqual(defOf(snapshot, "Filter"));
    expect(out.properties).toEqual(snapshot.properties);
    expect(schema).toEqual(snapshot);
  });

  it("breaks multi-hop mutual recursion at the deepest required edge and removes duplicate required entries", () => {
    const wrapped = declaredSchema({
      type: "object",
      properties: { entry: { $ref: "#/$defs/A" } },
      $defs: {
        A: {
          type: "object",
          properties: {
            wrapper: { type: "object", properties: { back: { $ref: "#/$defs/A" } }, required: ["back", "back"] },
          },
          required: ["wrapper"],
        },
      },
    });
    expect(defOf(wrapped, "A").required).toEqual(["wrapper"]);
    expect(propOf(defOf(wrapped, "A"), "wrapper").required).toEqual([]);

    const mutual = declaredSchema({
      type: "object",
      properties: { entry: { $ref: "#/$defs/A" } },
      $defs: {
        A: { type: "object", properties: { b: { $ref: "#/$defs/B" } }, required: ["b"] },
        B: { type: "object", properties: { a: { $ref: "#/$defs/A" } }, required: ["a"] },
      },
    });
    expect(defOf(mutual, "A").required).toEqual(["b"]);
    expect(defOf(mutual, "B").required).toEqual([]);
  });

  it("catches overlapping mandatory cycles and shared JS object references across optional/required edges", () => {
    const optionalPlusRequired = declaredSchema({
      type: "object",
      properties: { entry: { $ref: "#/$defs/A" } },
      $defs: {
        A: {
          type: "object",
          properties: { optB: { $ref: "#/$defs/B" }, reqB: { $ref: "#/$defs/B" } },
          required: ["reqB"],
        },
        B: { type: "object", properties: { reqA: { $ref: "#/$defs/A" } }, required: ["reqA"] },
      },
    });
    expect(defOf(optionalPlusRequired, "A").required).toEqual(["reqB"]);
    expect(defOf(optionalPlusRequired, "B").required).toEqual([]);

    const twoLoops = declaredSchema({
      type: "object",
      properties: { entry: { $ref: "#/$defs/A" } },
      $defs: {
        A: {
          type: "object",
          properties: { p1: { $ref: "#/$defs/B" }, p2: { $ref: "#/$defs/C" } },
          required: ["p1", "p2"],
        },
        B: { type: "object", additionalProperties: { $ref: "#/$defs/C" } },
        C: { type: "object", additionalProperties: { $ref: "#/$defs/A" } },
      },
    });
    expect(defOf(twoLoops, "A").required).toEqual([]);

    const sharedRef = { $ref: "#/$defs/Node" };
    const sharedAcrossProps = relaxRequiredRefLoops({
      type: "object",
      properties: { entry: sharedRef },
      $defs: {
        Helper: { type: "object", properties: { first: sharedRef } },
        Node: { type: "object", properties: { opt: sharedRef, req: sharedRef }, required: ["req"] },
      },
    });
    expect(defOf(sharedAcrossProps, "Node").required).toEqual([]);
  });

  it("removes positive minItems and non-null contains cycles on arrays and tuples", () => {
    const arrayOut = declaredSchema({
      type: "object",
      properties: { tree: { $ref: "#/$defs/NonEmptyTree" } },
      $defs: {
        NonEmptyTree: { type: "array", minItems: 1, items: { $ref: "#/$defs/NonEmptyTree" } },
      },
    });
    expect(defOf(arrayOut, "NonEmptyTree").minItems).toBeUndefined();
    expect(defOf(arrayOut, "NonEmptyTree").items).toEqual({ $ref: "#/$defs/NonEmptyTree" });

    const tupleOut = declaredSchema({
      type: "object",
      properties: {
        draft7: { $ref: "#/$defs/Tuple7" },
        draft2020: { $ref: "#/$defs/Prefix2020" },
        mixed: { $ref: "#/$defs/MixedTuple" },
        extra7: { $ref: "#/$defs/Additional7" },
        uneval: { $ref: "#/$defs/Unevaluated" },
        containsTree: { $ref: "#/$defs/ContainsTree" },
      },
      $defs: {
        Tuple7: { type: "array", minItems: 1, items: [{ $ref: "#/$defs/Tuple7" }] },
        Prefix2020: { type: "array", minItems: 1, prefixItems: [{ $ref: "#/$defs/Prefix2020" }] },
        MixedTuple: {
          type: "array",
          minItems: 2,
          prefixItems: [
            { anyOf: [{ $ref: "#/$defs/MixedTuple" }, { type: "null" }] },
            { $ref: "#/$defs/MixedTuple" },
          ],
        },
        Additional7: {
          type: "array",
          minItems: 2,
          items: [{ type: "string" }],
          additionalItems: { $ref: "#/$defs/Additional7" },
        },
        Unevaluated: {
          type: "array",
          minItems: 2,
          prefixItems: [{ type: "string" }],
          unevaluatedItems: { $ref: "#/$defs/Unevaluated" },
        },
        ContainsTree: { type: "array", contains: { $ref: "#/$defs/ContainsTree" } },
      },
    });
    expect(defOf(tupleOut, "Tuple7").minItems).toBeUndefined();
    expect(defOf(tupleOut, "Prefix2020").minItems).toBeUndefined();
    expect(defOf(tupleOut, "MixedTuple").minItems).toBeUndefined();
    expect(defOf(tupleOut, "Additional7").minItems).toBeUndefined();
    expect(defOf(tupleOut, "Unevaluated").minItems).toBeUndefined();
    expect((defOf(tupleOut, "ContainsTree").contains as SchemaObj).$ref).toBeUndefined();
  });

  it("breaks pure additionalProperties cycles without disturbing safe array items", () => {
    const jsonOut = declaredSchema({
      type: "object",
      properties: { payload: { $ref: "#/$defs/JsonValue" } },
      $defs: {
        JsonValue: {
          anyOf: [
            { type: "string" },
            { type: "number" },
            { type: "boolean" },
            { type: "null" },
            { type: "array", items: { $ref: "#/$defs/JsonValue" } },
            { type: "object", additionalProperties: { $ref: "#/$defs/JsonValue" } },
          ],
        },
      },
    });
    const variants = defOf(jsonOut, "JsonValue").anyOf as SchemaObj[];
    expect(variants[4].items).toEqual({ $ref: "#/$defs/JsonValue" });
    expect(variants[5].additionalProperties).toBe(true);

    const mapOut = declaredSchema({
      type: "object",
      properties: { map: { $ref: "#/$defs/JsonMap" } },
      $defs: {
        JsonMap: {
          type: "object",
          additionalProperties: { anyOf: [{ type: "string" }, { $ref: "#/$defs/JsonMap" }] },
        },
      },
    });
    expect(((defOf(mapOut, "JsonMap").additionalProperties as SchemaObj).anyOf as SchemaObj[])[1]).toEqual({
      type: "object",
    });

    const typedOut = declaredSchema({
      type: "object",
      properties: { typed: { $ref: "#/$defs/Map" }, described: { $ref: "#/$defs/Described" } },
      $defs: {
        Map: { type: "object", additionalProperties: { $ref: "#/$defs/Map" } },
        Described: { type: "object", additionalProperties: { $ref: "#/$defs/Described", description: "nested" } },
      },
    });
    expect(defOf(typedOut, "Map").additionalProperties).toEqual({ type: "object" });
    expect(defOf(typedOut, "Described").additionalProperties).toEqual({ type: "object", description: "nested" });
  });

  it("handles RFC 6901 §6 whole-fragment percent-decoding, escapes, and literal equivalence", () => {
    const makeSelfLoop = (ref: string): SchemaObj => ({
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
    });
    const literalOut = declaredSchema(makeSelfLoop("#/$defs/Node"));
    expect(defOf(literalOut, "Node").required).toEqual(["name"]);

    for (const encodedRef of ["#/%24defs%2FNode", "#%2F$defs%2FNode", "#%2F%24defs%2FNode", "#%2f$defs%2fNode"]) {
      const encodedOut = declaredSchema(makeSelfLoop(encodedRef));
      expect(defOf(encodedOut, "Node").required, encodedRef).toEqual(defOf(literalOut, "Node").required);
      expect(encodedOut.required, encodedRef).toEqual(["root"]);
    }

    const mixedEncoding = declaredSchema({
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      $defs: {
        Node: {
          type: "object",
          properties: { name: { type: "string" }, child: { $ref: "#%2F%24defs%2FNode" } },
          required: ["name", "child"],
        },
      },
    });
    expect(defOf(mixedEncoding, "Node").required).toEqual(["name"]);

    const nestedSlash = declaredSchema({
      type: "object",
      properties: { start: { $ref: "#/$defs/a%2Fb" } },
      $defs: {
        "a/b": {
          type: "object",
          properties: { untouched: { type: "string" } },
          required: ["untouched"],
        },
        a: {
          b: {
            type: "object",
            properties: { self: { $ref: "#/$defs/a%2Fb" } },
            required: ["self"],
          },
        },
      },
    });
    expect(defOf(nestedSlash, "a/b").required).toEqual(["untouched"]);
    expect((defOf(nestedSlash, "a").b as SchemaObj).required).toEqual([]);

    const escapedKeys = declaredSchema({
      type: "object",
      properties: {
        spaceAndSlash: { $ref: "#/$defs/a~1b~0c%20d" },
        tildeOne: { $ref: "#/$defs/~01" },
        pctTildeOne: { $ref: "#/$defs/%7E01b" },
        pctSlash: { $ref: "#/$defs/%7E1" },
        noDoubleDecode: { $ref: "#/$defs/%2520" },
        emptyKey: { $ref: "#/$defs/" },
      },
      $defs: {
        "a/b~c d": { type: "object", properties: { s: { $ref: "#/$defs/a~1b~0c%20d" } }, required: ["s"] },
        "~1": { type: "object", properties: { s: { $ref: "#/$defs/~01" } }, required: ["s"] },
        "~1b": { type: "object", properties: { s: { $ref: "#/$defs/%7E01b" } }, required: ["s"] },
        "/": { type: "object", properties: { s: { $ref: "#/$defs/%7E1" } }, required: ["s"] },
        "%20": { type: "object", properties: { s: { $ref: "#/$defs/%2520" } }, required: ["s"] },
        "": { type: "object", properties: { s: { $ref: "#/$defs/" } }, required: ["s"] },
      },
    });
    for (const key of ["a/b~c d", "~1", "~1b", "/", "%20", ""]) {
      expect(defOf(escapedKeys, key).required, key).toEqual([]);
    }

    const malformedAndAnchor = deepFreeze({
      type: "object",
      properties: {
        bad: { $ref: "#/$defs/%E0%A4%A" },
        anchor: { $ref: "#$defs/Anchor" },
      },
      $defs: {
        "%E0%A4%A": { type: "object", properties: { s: { $ref: "#/$defs/%E0%A4%A" } }, required: ["s"] },
        Anchor: { type: "object", properties: { s: { $ref: "#$defs/Anchor" } }, required: ["s"] },
      },
    });
    expect(declaredSchema(malformedAndAnchor)).toEqual(malformedAndAnchor);
  });

  it("handles root refs, Draft-07 definitions, allOf+$ref required, non-standard defs, proto safety, and JS DAGs", () => {
    const rootSelf = declaredSchema({
      type: "object",
      properties: { label: { type: "string" }, next: { $ref: "#" } },
      required: ["label", "next"],
    });
    expect(rootSelf.required).toEqual(["label"]);

    const draft07 = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/definitions/Node" } },
      definitions: {
        Node: { type: "object", properties: { next: { $ref: "#/definitions/Node" } }, required: ["next"] },
      },
    });
    expect(defOf(draft07, "Node", "definitions").required).toEqual([]);

    const nonDefs = declaredSchema({
      type: "object",
      properties: {
        node: { type: "object", properties: { self: { $ref: "#/properties/node" } }, required: ["self"] },
      },
    });
    expect(propOf(nonDefs, "node").required).toEqual([]);

    const allOfInline = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        Node: {
          allOf: [
            { type: "object", properties: { child: { $ref: "#/$defs/Node" } } },
            { required: ["child"] },
          ],
        },
      },
    });
    expect((defOf(allOfInline, "Node").allOf as SchemaObj[])[1].required).toEqual([]);

    const allOfRefBase = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        BaseNode: {
          type: "object",
          properties: { name: { type: "string" }, child: { $ref: "#/$defs/Node" } },
          required: ["name"],
        },
        Node: { allOf: [{ $ref: "#/$defs/BaseNode" }, { required: ["child"] }] },
      },
    });
    expect(defOf(allOfRefBase, "BaseNode").required).toEqual(["name"]);
    expect((defOf(allOfRefBase, "Node").allOf as SchemaObj[])[1].required).toEqual([]);

    const allOfRefReq = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        ReqChild: { required: ["child"] },
        Node: {
          type: "object",
          properties: { child: { $ref: "#/$defs/Node" } },
          allOf: [{ $ref: "#/$defs/ReqChild" }],
        },
      },
    });
    expect(defOf(allOfRefReq, "ReqChild").required).toEqual([]);

    const siblingRefReq = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        BaseNode: { type: "object", properties: { child: { $ref: "#/$defs/Node" } } },
        Node: { $ref: "#/$defs/BaseNode", required: ["child"] },
      },
    });
    expect(defOf(siblingRefReq, "Node").required).toEqual([]);

    const siblingRefProps = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        ReqChild: { required: ["child"] },
        Node: { $ref: "#/$defs/ReqChild", type: "object", properties: { child: { $ref: "#/$defs/Node" } } },
      },
    });
    expect(defOf(siblingRefProps, "ReqChild").required).toEqual([]);

    const outerReqAnyOf = declaredSchema({
      type: "object",
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        Node: {
          type: "object",
          required: ["child"],
          anyOf: [{ properties: { child: { $ref: "#/$defs/Node" } } }],
        },
      },
    });
    expect(defOf(outerReqAnyOf, "Node").required).toEqual([]);

    const aliasOut = declaredSchema({
      type: "object",
      properties: { alias: { $ref: "#/$defs/A" }, union: { $ref: "#/$defs/U" } },
      $defs: {
        A: { $ref: "#/$defs/B" },
        B: { $ref: "#/$defs/A" },
        U: { anyOf: [{ type: "string" }, { $ref: "#/$defs/U" }] },
      },
    });
    expect(defOf(aliasOut, "B").$ref).toBeUndefined();
    expect((defOf(aliasOut, "U").anyOf as SchemaObj[])[1].$ref).toBeUndefined();

    const bundleOut = declaredSchema({
      type: "object",
      properties: { bundle: { $ref: "#/x-defs/Bundle" } },
      "x-defs": {
        Bundle: { type: "object", properties: { a: { $ref: "#/x-defs/A" }, b: { $ref: "#/x-defs/B" } } },
        A: { type: "object", properties: { self: { $ref: "#/x-defs/A" } }, required: ["self"] },
        B: { type: "object", properties: { self: { $ref: "#/x-defs/B" } }, required: ["self"] },
      },
    });
    expect(defOf(bundleOut, "A", "x-defs").required).toEqual([]);
    expect(defOf(bundleOut, "B", "x-defs").required).toEqual([]);

    const ownProtoDefs: SchemaObj = {};
    for (const key of ["__proto__", "constructor"]) {
      Object.defineProperty(ownProtoDefs, key, {
        value: { type: "object", properties: { self: { $ref: `#/$defs/${key}` } }, required: ["self"] },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    const protoOut = declaredSchema({
      type: "object",
      properties: { p: { $ref: "#/$defs/__proto__" }, c: { $ref: "#/$defs/constructor" } },
      $defs: ownProtoDefs,
    });
    const protoDefs = protoOut.$defs as SchemaObj;
    expect(Object.getOwnPropertyDescriptor(protoDefs, "__proto__")?.value.required).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(protoDefs, "constructor")?.value.required).toEqual([]);

    const sharedNameMap: SchemaObj = { $ref: "#/$defs/Node" };
    const sharedOut = relaxRequiredRefLoops({
      type: "object",
      properties: sharedNameMap,
      $defs: { Node: { type: "object", properties: { child: sharedNameMap }, required: ["child"] } },
    });
    expect(defOf(sharedOut, "Node").required).toEqual([]);

    const jsCyclic: SchemaObj = {
      type: "object",
      properties: { ok: { $ref: "#/$defs/Ok" } },
      $defs: { Ok: { type: "string" } },
    };
    (jsCyclic.properties as SchemaObj).self = jsCyclic;
    expect(() => relaxRequiredRefLoops(jsCyclic)).not.toThrow();

    let dagNode: SchemaObj = { type: "object", properties: { self: { $ref: "#/$defs/Node" } }, required: ["self"] };
    for (let i = 0; i < 20; i += 1) dagNode = { type: "object", properties: { a: dagNode, b: dagNode } };
    const jsDagOut = relaxRequiredRefLoops({
      type: "object",
      properties: { root: dagNode },
      $defs: { Node: { type: "object", properties: { child: { $ref: "#/$defs/Node" } }, required: ["child"] } },
    });
    expect(defOf(jsDagOut, "Node").required).toEqual([]);
  });

  it("relaxes contradictory and non-nullable combinator schemas while preserving already-safe recursive schemas", () => {
    const nodeWithChild = (child: SchemaObj, extraDefs: Record<string, SchemaObj> = {}): SchemaObj => ({
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      $defs: {
        ...extraDefs,
        Node: { type: "object", properties: { child }, required: ["child"] },
      },
    });
    const nodeWithChildren = (children: SchemaObj, extraDefs: Record<string, SchemaObj> = {}): SchemaObj => ({
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: {
        ...extraDefs,
        Node: { type: "object", properties: { children }, required: ["children"] },
      },
    });
    const arrayTree = (body: SchemaObj): SchemaObj => ({
      type: "object",
      properties: { tree: { $ref: "#/$defs/Tree" } },
      $defs: { Tree: { type: "array", ...body } },
    });
    const nullableNodeDef = { NullableNode: { anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] } };

    const nonNullableCases: Record<string, SchemaObj> = {
      outerNonNullAnyOf: nodeWithChild({ type: "object", anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] }),
      outerNonNullConstNull: nodeWithChild({ type: "object", const: null, $ref: "#/$defs/Node" }),
      outerNonNullEnumNull: nodeWithChild({ type: "object", enum: [null], $ref: "#/$defs/Node" }),
      outerNonNullRefToNullable: nodeWithChild({ type: "object", $ref: "#/$defs/NullableNode" }, nullableNodeDef),
      siblingRefAndAnyOf: nodeWithChild({ $ref: "#/$defs/Node", anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] }),
      allOfObjectAndNullable: nodeWithChild({ allOf: [{ $ref: "#/$defs/Node" }, { nullable: true }] }),
      oneOfDoubleNull: nodeWithChild({ oneOf: [{ $ref: "#/$defs/NullableNode" }, { type: "null" }] }, nullableNodeDef),
      oneOfTwoNullLiterals: nodeWithChild({ oneOf: [{ $ref: "#/$defs/Node" }, { type: "null" }, { const: null }] }),
      nullableTrueWithConst: nodeWithChild({ $ref: "#/$defs/Node", nullable: true, const: "foo" }),
      nullableTrueWithEnum: nodeWithChild({ $ref: "#/$defs/Node", nullable: true, enum: ["a"] }),
      anyOfWithNotNull: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }], not: { type: "null" } }),
      notEmptyObj: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { type: "null", not: {} }] }),
      oneOfEmptyAndNull: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { oneOf: [{}, { type: "null" }] }] }),
      emptyAnyOf: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { anyOf: [] }] }),
    };
    for (const [name, schema] of Object.entries(nonNullableCases)) {
      const out = declaredSchema(deepFreeze(schema), name);
      expect(defOf(out, "Node").required, name).toEqual([]);
    }

    const safeSchemas: Record<string, SchemaObj> = {
      optionalProperty: {
        type: "object",
        properties: { root: { $ref: "#/$defs/Node" } },
        $defs: {
          Node: {
            type: "object",
            properties: { name: { type: "string" }, child: { $ref: "#/$defs/Node" } },
            required: ["name"],
          },
        },
      },
      nullableAnyOf: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] }),
      nullableOneOf: nodeWithChild({ oneOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] }),
      typeArrayNull: nodeWithChild({
        type: ["object", "null"],
        properties: { next: { $ref: "#/$defs/Node" } },
        required: ["next"],
      }),
      openApiNullable: nodeWithChild({ $ref: "#/$defs/Node", nullable: true }),
      openApiNullableAllOf: nodeWithChild({ nullable: true, allOf: [{ $ref: "#/$defs/Node" }] }),
      indirectNullableRef: nodeWithChild({ $ref: "#/$defs/NullableNode" }, nullableNodeDef),
      constNullNullable: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { const: null }] }),
      enumNullNullable: nodeWithChild({ anyOf: [{ $ref: "#/$defs/Node" }, { enum: [null] }] }),
      zeroLengthArrayDefault: nodeWithChildren({ type: "array", items: { $ref: "#/$defs/Node" } }),
      zeroLengthArrayExplicit: nodeWithChildren({ type: "array", minItems: 0, items: { $ref: "#/$defs/Node" } }),
      prefixItemsWithRestItems: arrayTree({ minItems: 1, prefixItems: [{ type: "string" }], items: { $ref: "#/$defs/Tree" } }),
      nullableItemsAnyOf: nodeWithChildren({
        type: "array",
        minItems: 1,
        items: { anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] },
      }),
      nullableItemsOneOfConstNull: arrayTree({
        minItems: 1,
        items: { oneOf: [{ $ref: "#/$defs/Tree" }, { const: null }] },
      }),
      nullableItemsOpenApi: arrayTree({ minItems: 1, items: { $ref: "#/$defs/Tree", nullable: true } }),
      nullableItemsTypeUnion: nodeWithChildren({
        type: "array",
        minItems: 1,
        items: { type: ["object", "null"], properties: { next: { $ref: "#/$defs/Node" } }, required: ["next"] },
      }),
      nullableItemsIndirectRef: nodeWithChildren(
        { type: "array", minItems: 1, items: { $ref: "#/$defs/NullableNode" } },
        nullableNodeDef,
      ),
      nullableTupleDraft7: arrayTree({
        minItems: 1,
        items: [{ anyOf: [{ $ref: "#/$defs/Tree" }, { type: "null" }] }],
      }),
      nullablePrefixItems2020: arrayTree({
        minItems: 1,
        prefixItems: [{ anyOf: [{ $ref: "#/$defs/Tree" }, { type: "null" }] }],
      }),
      nullableAdditionalItems: arrayTree({
        minItems: 2,
        items: [{ type: "string" }],
        additionalItems: { anyOf: [{ $ref: "#/$defs/Tree" }, { type: "null" }] },
      }),
      nullableUnevaluatedItems: arrayTree({
        minItems: 2,
        prefixItems: [{ type: "string" }],
        unevaluatedItems: { anyOf: [{ $ref: "#/$defs/Tree" }, { type: "null" }] },
      }),
      nullableContains: arrayTree({ contains: { anyOf: [{ $ref: "#/$defs/Tree" }, { type: "null" }] } }),
      emptyObjExit: nodeWithChildren({ type: "array", minItems: 1, items: { anyOf: [{ $ref: "#/$defs/Node" }, {}] } }),
      allOfNullAndEmpty: nodeWithChildren({
        type: "array",
        minItems: 1,
        items: { anyOf: [{ $ref: "#/$defs/Node" }, { allOf: [{ type: "null" }, {}] }] },
      }),
      booleanTrueExit: nodeWithChildren({ type: "array", minItems: 1, items: { anyOf: [{ $ref: "#/$defs/Node" }, true] } }),
      notFalseExit: nodeWithChildren({ type: "array", minItems: 1, items: { anyOf: [{ $ref: "#/$defs/Node" }, { not: false }] } }),
    };
    for (const [name, schema] of Object.entries(safeSchemas)) {
      expect(declaredSchema(deepFreeze(schema), name), name).toEqual(schema);
    }
  });

  it("preserves non-recursive diamonds, deep DAGs, keyword-named properties, unresolvable/external/proto refs, and const->enum", () => {
    const diamond = deepFreeze({
      type: "object",
      properties: {
        billingAddress: { $ref: "#/$defs/Address" },
        shippingAddress: { $ref: "#/$defs/Address" },
      },
      required: ["billingAddress", "shippingAddress"],
      $defs: {
        Address: {
          type: "object",
          properties: { street: { type: "string" }, city: { type: "string" }, country: { const: "US" } },
          required: ["street", "city"],
        },
      },
    });
    const diamondOut = declaredSchema(diamond, "diamond");
    expect(diamondOut.required).toEqual(["billingAddress", "shippingAddress"]);
    expect(defOf(diamondOut, "Address").required).toEqual(["street", "city"]);
    expect(propOf(defOf(diamondOut, "Address"), "country")).toEqual({ enum: ["US"] });

    const deepDefs: SchemaObj = {
      L0: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    };
    for (let i = 1; i <= 25; i += 1) {
      deepDefs[`L${i}`] = {
        type: "object",
        properties: { left: { $ref: `#/$defs/L${i - 1}` }, right: { $ref: `#/$defs/L${i - 1}` } },
        required: ["left", "right"],
      };
    }
    const deepOut = declaredSchema({
      type: "object",
      properties: { top: { $ref: "#/$defs/L25" } },
      required: ["top"],
      $defs: deepDefs,
    });
    expect(defOf(deepOut, "L25").required).toEqual(["left", "right"]);

    let nullDag: SchemaObj = { anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] };
    for (let i = 0; i < 20; i += 1) nullDag = { allOf: [nullDag, nullDag] };
    const diamondNullSafe = {
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      $defs: { Node: { type: "object", properties: { child: nullDag }, required: ["child"] } },
    };
    expect(defOf(relaxRequiredRefLoops(diamondNullSafe), "Node").required).toEqual(["child"]);

    let loopDag: SchemaObj = { $ref: "#/$defs/Loop" };
    for (let i = 0; i < 20; i += 1) loopDag = { anyOf: [loopDag, loopDag] };
    const diamondNonNullLoop = {
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      $defs: {
        Loop: { anyOf: [{ $ref: "#/$defs/Loop" }, { type: "string" }] },
        Node: { type: "object", properties: { child: loopDag }, required: ["child"] },
      },
    };
    expect(() => relaxRequiredRefLoops(diamondNonNullLoop)).not.toThrow();

    const literalKeywordProps = {
      type: "object",
      properties: {
        $ref: { type: "string" },
        required: { type: "boolean" },
        $defs: { type: "object", properties: { ok: { type: "string" } } },
      },
      required: ["$ref"],
    };
    expect(declaredSchema(literalKeywordProps, "literal_props")).toEqual(literalKeywordProps);

    const edgeRefs = {
      type: "object",
      properties: {
        missing: { $ref: "#/$defs/Missing" },
        external: { $ref: "https://example.com/schema.json" },
        badEncoding: { $ref: "#/$defs/%E0%A4%A" },
        protoCtor: { $ref: "#/constructor/prototype" },
        protoKey: { $ref: "#/$defs/__proto__" },
      },
      required: ["missing", "external", "badEncoding", "protoCtor", "protoKey"],
    };
    expect(declaredSchema(edgeRefs, "edge_refs")).toEqual(edgeRefs);
  });
});
