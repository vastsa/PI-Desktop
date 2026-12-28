import { describe, expect, it } from "vitest";
import type { Tool } from "@earendil-works/pi-ai";
import { convertTools, relaxRequiredRefLoops } from "@earendil-works/pi-ai/api/google-shared";

type SchemaObj = Record<string, unknown>;

function makeTool(name: string, parameters: SchemaObj): Tool {
  return { name, description: `Synthetic tool ${name}`, parameters: parameters as Tool["parameters"] };
}

function toWire(name: string, parameters: SchemaObj): SchemaObj {
  return convertTools([makeTool(name, parameters)], false, true)?.[0]?.functionDeclarations[0]
    ?.parametersJsonSchema as SchemaObj;
}

describe("Google tool schema iterative scaling, invalidation, and nullability soundness", () => {
  it("handles 24k acyclic, cyclic, and nullable $ref chains without stack overflow", () => {
    const count = 24_000;

    // Exact acyclic fixture from review #6504324083: must stay untouched.
    const acyclicDefs: SchemaObj = {};
    for (let i = 0; i < count; i += 1) {
      acyclicDefs[`N${i}`] =
        i + 1 < count
          ? { $ref: `#/$defs/N${i + 1}` }
          : { type: "object", properties: { value: { type: "string" } } };
    }
    const acyclicParams: SchemaObj = {
      type: "object",
      properties: { root: { $ref: "#/$defs/N0" } },
      required: ["root"],
      $defs: acyclicDefs,
    };
    const acyclicWire = toWire("chain", acyclicParams);
    expect(acyclicWire.required).toEqual(["root"]);
    expect((acyclicWire.$defs as Record<string, SchemaObj>).N0.$ref).toBe("#/$defs/N1");
    expect((acyclicWire.$defs as Record<string, SchemaObj>).N23999).toEqual({
      type: "object",
      properties: { value: { type: "string" } },
    });
    expect(acyclicWire).toEqual(acyclicParams);
    expect((acyclicParams.$defs as Record<string, SchemaObj>).N0.$ref).toBe("#/$defs/N1");

    // 24k cyclic chains: pure $ref alias cycle and required-property cycle.
    const aliasDefs: SchemaObj = {};
    for (let i = 0; i < count; i += 1) aliasDefs[`N${i}`] = { $ref: `#/$defs/N${(i + 1) % count}` };
    const aliasParams: SchemaObj = {
      type: "object",
      properties: { root: { $ref: "#/$defs/N0" } },
      required: ["root"],
      $defs: aliasDefs,
    };
    const aliasWire = toWire("alias_cycle", aliasParams);
    expect((aliasWire.$defs as Record<string, SchemaObj>).N23999.$ref).toBeUndefined();
    expect((aliasParams.$defs as Record<string, SchemaObj>).N23999.$ref).toBe("#/$defs/N0");
    expect(relaxRequiredRefLoops(aliasWire)).toBe(aliasWire);

    const reqDefs: SchemaObj = {};
    for (let i = 0; i < count; i += 1) {
      reqDefs[`N${i}`] =
        i === 0
          ? { type: "object", required: ["next"], properties: { next: { $ref: "#/$defs/N1" } } }
          : { $ref: `#/$defs/N${(i + 1) % count}` };
    }
    const reqParams: SchemaObj = {
      type: "object",
      properties: { root: { $ref: "#/$defs/N0" } },
      required: ["root"],
      $defs: reqDefs,
    };
    const reqWire = toWire("req_cycle", reqParams);
    expect((reqWire.$defs as Record<string, SchemaObj>).N0.required).toEqual([]);
    expect((reqParams.$defs as Record<string, SchemaObj>).N0.required).toEqual(["next"]);
    expect(relaxRequiredRefLoops(reqWire)).toBe(reqWire);

    // 24k nullable, non-nullable, and cyclic non-nullable exit chains.
    const makeExitChain = (terminal: (i: number) => SchemaObj): SchemaObj => {
      const defs: SchemaObj = {
        Node: {
          type: "object",
          required: ["children"],
          properties: {
            children: { type: "array", minItems: 1, items: { anyOf: [{ $ref: "#/$defs/Node" }, { $ref: "#/$defs/E0" }] } },
          },
        },
      };
      for (let i = 0; i < count; i += 1) defs[`E${i}`] = terminal(i);
      return { type: "object", properties: { root: { $ref: "#/$defs/Node" } }, required: ["root"], $defs: defs };
    };
    const nullChain = makeExitChain((i) => (i + 1 < count ? { $ref: `#/$defs/E${i + 1}` } : { type: "null" }));
    const nullWire = toWire("null_chain", nullChain);
    expect((nullWire.$defs as Record<string, SchemaObj>).Node.required).toEqual(["children"]);
    expect(((nullWire.$defs as Record<string, SchemaObj>).Node.properties as Record<string, SchemaObj>).children.minItems).toBe(1);
    expect(nullWire).toEqual(nullChain);

    const strChain = makeExitChain((i) => (i + 1 < count ? { $ref: `#/$defs/E${i + 1}` } : { type: "string" }));
    const strWire = toWire("str_chain", strChain);
    expect((strWire.$defs as Record<string, SchemaObj>).Node.required).toEqual([]);
    expect(relaxRequiredRefLoops(strWire)).toBe(strWire);
    // Phase 1 breaks the pure $ref alias cycle E23999 -> E0 into {}, which accepts null, so Node.required stays intact.
    const cycChain = makeExitChain((i) => ({ $ref: `#/$defs/E${(i + 1) % count}` }));
    const cycWire = toWire("cyc_chain", cycChain);
    expect((cycWire.$defs as Record<string, SchemaObj>).E23999.$ref).toBeUndefined();
    expect((cycWire.$defs as Record<string, SchemaObj>).Node.required).toEqual(["children"]);
    expect(relaxRequiredRefLoops(cycWire)).toBe(cycWire);
  }, 20_000);

  it("scales linearly on 1,600 required-alias cycles and chained allOf/nullable self-loops", () => {
    // Exact fixture from review #6505821038: required root properties referencing required alias cycles.
    const count = 1_600;
    const properties: SchemaObj = {};
    const $defs: SchemaObj = {};
    const required: string[] = [];
    for (let i = 0; i < count; i += 1) {
      properties[`p${i}`] = { $ref: `#/$defs/A${i}` };
      required.push(`p${i}`);
      $defs[`A${i}`] = {
        $ref: `#/$defs/B${i}`,
        required: ["x"],
        properties: { x: { type: "string" } },
      };
      $defs[`B${i}`] = { $ref: `#/$defs/A${i}` };
    }
    const reqAliasParams: SchemaObj = { type: "object", properties, required, $defs };
    const reqAliasWire = toWire("many_required_alias", reqAliasParams);
    const reqAliasDefs = reqAliasWire.$defs as Record<string, SchemaObj>;
    expect(reqAliasWire.required).toEqual(required);
    for (let i = 0; i < count; i += 1) {
      expect(reqAliasDefs[`B${i}`].$ref).toBeUndefined();
      expect(reqAliasDefs[`A${i}`].required).toEqual(["x"]);
      expect(($defs[`B${i}`] as SchemaObj).$ref).toBe(`#/$defs/A${i}`);
    }
    expect(relaxRequiredRefLoops(reqAliasWire)).toBe(reqAliasWire);

    // 1,600 chained allOf self-loops (no required / nullable metadata).
    const allOfChainDefs: SchemaObj = {};
    for (let i = 0; i < count; i += 1) {
      allOfChainDefs[`C${i}`] = {
        allOf: [
          ...(i + 1 < count ? [{ $ref: `#/$defs/C${i + 1}` }] : []),
          { $ref: `#/$defs/C${i}` },
        ],
      };
    }
    const allOfChainWire = toWire("chained_allof_loops", {
      type: "object",
      properties: { root: { $ref: "#/$defs/C0" } },
      $defs: allOfChainDefs,
    });
    const allOfOutDefs = allOfChainWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < count; i += 1) {
      const branches = allOfOutDefs[`C${i}`].allOf as SchemaObj[];
      expect(branches[branches.length - 1].$ref).toBeUndefined();
    }
    expect(relaxRequiredRefLoops(allOfChainWire)).toBe(allOfChainWire);
    const watchDefs: SchemaObj = {};
    for (let i = 0; i < count; i += 1) {
      watchDefs[`C${i}`] = {
        anyOf: [
          ...(i + 1 < count ? [{ $ref: `#/$defs/C${i + 1}` }] : []),
          { $ref: `#/$defs/C${i}` },
        ],
      };
    }
    const watchWire = toWire("nullable_watched_chain", {
      type: "object",
      required: ["x"],
      properties: { x: { $ref: "#/$defs/C0" } },
      $defs: watchDefs,
    });
    const watchOutDefs = watchWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < count; i += 1) {
      const branches = watchOutDefs[`C${i}`].anyOf as SchemaObj[];
      expect(branches[branches.length - 1].$ref).toBeUndefined();
    }
    expect(relaxRequiredRefLoops(watchWire)).toBe(watchWire);
  }, 20_000);

  it("handles deep allOf/sibling-$ref chains, thousands of independent cycles, deep trees, SCCs, and taint propagation", () => {
    // 12k allOf+required and sibling-$ref+required chains (acyclic).
    const chainLen = 12_000;
    const allOfDefs: SchemaObj = {};
    const sibDefs: SchemaObj = {};
    for (let i = 0; i < chainLen; i += 1) {
      allOfDefs[`N${i}`] =
        i + 1 < chainLen
          ? { allOf: [{ $ref: `#/$defs/N${i + 1}` }] }
          : { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
      sibDefs[`N${i}`] =
        i + 1 < chainLen
          ? { $ref: `#/$defs/N${i + 1}`, ...(i === 0 ? { required: ["a"] } : {}) }
          : { type: "object", properties: { a: { type: "string" } } };
    }
    expect(
      (toWire("allof_chain", { type: "object", properties: { root: { $ref: "#/$defs/N0" } }, $defs: allOfDefs }).$defs as Record<string, SchemaObj>).N11999.required,
    ).toEqual(["a"]);
    expect(
      (toWire("sib_chain", { type: "object", properties: { root: { $ref: "#/$defs/N0" } }, $defs: sibDefs }).$defs as Record<string, SchemaObj>).N0.required,
    ).toEqual(["a"]);

    // 3,000 independent required self-loops + 1,000 additionalProperties + 1,000 A<->B alias cycles.
    const multiProps: SchemaObj = {};
    const multiDefs: SchemaObj = {};
    for (let i = 0; i < 3_000; i += 1) {
      multiProps[`r${i}`] = { $ref: `#/$defs/L${i}` };
      multiDefs[`L${i}`] = { type: "object", required: ["self"], properties: { self: { $ref: `#/$defs/L${i}` } } };
    }
    for (let i = 0; i < 1_000; i += 1) {
      multiProps[`ap${i}`] = { $ref: `#/$defs/M${i}` };
      multiDefs[`M${i}`] = { additionalProperties: { $ref: `#/$defs/M${i}` } };
      multiProps[`al${i}`] = { $ref: `#/$defs/A${i}` };
      multiDefs[`A${i}`] = { $ref: `#/$defs/B${i}` };
      multiDefs[`B${i}`] = { $ref: `#/$defs/A${i}` };
    }
    const multiWire = toWire("multi_cycles", { type: "object", properties: multiProps, $defs: multiDefs });
    const multiWireDefs = multiWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < 3_000; i += 1) {
      expect(multiWireDefs[`L${i}`].required).toEqual([]);
      expect((multiDefs[`L${i}`] as SchemaObj).required).toEqual(["self"]);
    }
    for (let i = 0; i < 1_000; i += 1) {
      expect(multiWireDefs[`M${i}`].additionalProperties).toBe(true);
      expect(multiWireDefs[`B${i}`].$ref).toBeUndefined();
    }

    // Deeply nested object tree (12k levels) + cyclic JS array.
    let deepLeaf: SchemaObj = { type: "object", properties: { self: { $ref: "#/$defs/Loop" } }, required: ["self"] };
    for (let i = 0; i < 12_000; i += 1) deepLeaf = { type: "object", properties: { next: deepLeaf } };
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    const deepOut = relaxRequiredRefLoops({
      type: "object",
      properties: { deep: deepLeaf },
      anyOf: cyclicArr,
      $defs: { Loop: { type: "object", properties: { s: { $ref: "#/$defs/Loop" } }, required: ["s"] } },
    });
    expect((deepOut.$defs as Record<string, SchemaObj>).Loop.required).toEqual([]);

    // Multi-required allOf/$ref SCC entered at C: Phase 1 breaks B.$ref so A->B->C->A is acyclic without dropping A.required.
    const sccWire = toWire("multi_req_scc", {
      type: "object",
      properties: { entry: { $ref: "#/$defs/C" } },
      $defs: {
        A: { allOf: [{ $ref: "#/$defs/B" }], required: ["a"] },
        B: { $ref: "#/$defs/C" },
        C: { allOf: [{ $ref: "#/$defs/A" }], required: ["c"], properties: { a: { $ref: "#/$defs/A" } } },
      },
    });
    expect((sccWire.$defs as Record<string, SchemaObj>).B.$ref).toBeUndefined();
    expect((sccWire.$defs as Record<string, SchemaObj>).A.required).toEqual(["a"]);
    expect(relaxRequiredRefLoops(sccWire)).toBe(sccWire);
    // When C.properties.a points directly to C, Phase 2 still inherits A.required across C.allOf[0] -> A and relaxes A.required.
    const sccDirectWire = toWire("multi_req_scc_direct", {
      type: "object",
      properties: { entry: { $ref: "#/$defs/C" } },
      $defs: {
        A: { allOf: [{ $ref: "#/$defs/B" }], required: ["a"] },
        B: { $ref: "#/$defs/C" },
        C: { allOf: [{ $ref: "#/$defs/A" }], required: ["c"], properties: { a: { type: "object", $ref: "#/$defs/C" } } },
      },
    });
    expect((sccDirectWire.$defs as Record<string, SchemaObj>).B.$ref).toBeUndefined();
    expect((sccDirectWire.$defs as Record<string, SchemaObj>).A.required).toEqual([]);
    expect(relaxRequiredRefLoops(sccDirectWire)).toBe(sccDirectWire);

    // ref-backedge breaking RefHolder flips not:{$ref:"#/$defs/RefHolder"} into a secondary mandatory cycle.
    const rebuildWire = toWire("ref_backedge_rebuild", {
      type: "object",
      properties: { target: { $ref: "#/$defs/Target" }, holder: { $ref: "#/$defs/RefHolder" }, b: { $ref: "#/$defs/B" } },
      $defs: {
        Target: { enum: ["x"], additionalProperties: { $ref: "#/$defs/RefHolder" } },
        RefHolder: { $ref: "#/$defs/Target", description: "keepRefObject" },
        B: {
          type: "object",
          required: ["p"],
          properties: { p: { anyOf: [{ $ref: "#/$defs/B" }, { not: { $ref: "#/$defs/RefHolder" } }] } },
        },
      },
    });
    expect((rebuildWire.$defs as Record<string, SchemaObj>).RefHolder.$ref).toBeUndefined();
    expect((rebuildWire.$defs as Record<string, SchemaObj>).RefHolder.description).toBe("keepRefObject");
    expect((rebuildWire.$defs as Record<string, SchemaObj>).B.required).toEqual([]);

    // Stale required-property edge after ref-backedge deletion must not drop required.
    const staleReqWire = toWire("stale_req_after_ref_break", {
      type: "object",
      $defs: {
        T: {
          type: "object",
          properties: { x: { $ref: "#/$defs/T/additionalProperties" } },
          additionalProperties: {
            type: "object",
            required: ["x"],
            properties: { x: { type: "string" } },
            allOf: [{ $ref: "#/$defs/T" }],
          },
        },
      },
    });
    const staleAp = (staleReqWire.$defs as Record<string, SchemaObj>).T.additionalProperties as SchemaObj;
    expect((staleAp.allOf as SchemaObj[])[0].$ref).toBeUndefined();
    expect(staleAp.required).toEqual(["x"]);

    // Downward taint propagation (inheritedRequiredOwners): enter CycleB first so CycleA.$ref breaks and ReqX.required stays intact.
    const inheritTaintWire = toWire("inherit_taint", {
      properties: { first: { $ref: "#/$defs/CycleB" } },
      $defs: {
        ReqX: { type: "object", required: ["x"] },
        CycleA: { $ref: "#/$defs/CycleB" },
        CycleB: { allOf: [{ $ref: "#/$defs/CycleA" }, { $ref: "#/$defs/ReqX" }] },
        Consumer: {
          allOf: [
            { $ref: "#/$defs/CycleA" },
            { type: "object", properties: { x: { $ref: "#/$defs/Consumer/allOf/1" } } },
          ],
        },
      },
    });
    expect((inheritTaintWire.$defs as Record<string, SchemaObj>).CycleA.$ref).toBeUndefined();
    expect((inheritTaintWire.$defs as Record<string, SchemaObj>).ReqX.required).toEqual(["x"]);

    // Monotonic nullable taint: breaking Ref1 then Ref2 inside V must not over-break W.required.
    const monoNullWire = toWire("mono_null_taint", {
      type: "object",
      $defs: {
        Ref1: { $ref: "#/$defs/Ref1", description: "r1" },
        Ref2: { $ref: "#/$defs/Ref2", description: "r2" },
        V: { anyOf: [{ $ref: "#/$defs/Ref1" }, { $ref: "#/$defs/Ref2" }] },
        W: {
          type: "object",
          required: ["y"],
          properties: { y: { anyOf: [{ $ref: "#/$defs/V" }, { $ref: "#/$defs/W" }] } },
        },
      },
    });
    expect((monoNullWire.$defs as Record<string, SchemaObj>).W.required).toEqual(["y"]);
    expect(relaxRequiredRefLoops(monoNullWire)).toBe(monoNullWire);

    // Shared additionalProperties $ref object across multiple parents must not exhaust breakBudget early.
    const sharedAp: SchemaObj = { $ref: "#" };
    const sharedOut = relaxRequiredRefLoops({
      additionalProperties: sharedAp,
      allOf: Array.from({ length: 5 }, () => ({ additionalProperties: sharedAp })),
    });
    expect(sharedOut.additionalProperties).toBe(true);
    for (const branch of sharedOut.allOf as SchemaObj[]) expect(branch.additionalProperties).toBe(true);
  }, 20_000);

  it("handles definitive-false overrides in checkNullableSchema, shared allOf DAGs, dependentSchemas, and shared required owners", () => {
    // oneOf with a cyclic allOf branch that also has a definitive-false sibling (both branch orders).
    for (const reverse of [false, true]) {
      const branches = [
        { allOf: [{ $ref: "#/$defs/MaybeNode" }, { type: "string" }] },
        { type: "null" },
      ];
      const schema: SchemaObj = {
        type: "object",
        required: ["root"],
        properties: { root: { $ref: "#/$defs/Node" } },
        $defs: {
          Node: {
            type: "object",
            required: ["children"],
            properties: {
              children: { type: "array", minItems: 1, items: { anyOf: [{ $ref: "#/$defs/Node" }, { $ref: "#/$defs/MaybeNode" }] } },
            },
          },
          MaybeNode: { oneOf: reverse ? branches.reverse() : branches },
        },
      };
      const out = toWire(`maybe_${reverse}`, schema);
      expect((out.$defs as Record<string, SchemaObj>).Node.required, String(reverse)).toEqual(["children"]);
    }

    // Non-monotone cycle (if/not/oneOf) must not commit order-dependent memo and leave a live mandatory cycle.
    const nonMonotoneWire = toWire("non_monotone_cycle", {
      $defs: {
        A: { if: { $ref: "#/$defs/B" }, then: {}, else: { type: "object", $ref: "#/$defs/C" } },
        B: { not: { $ref: "#/$defs/A" }, oneOf: [{ type: "null" }, { allOf: [{ $ref: "#/$defs/A" }] }] },
        C: { properties: { p: { $ref: "#/$defs/D" } }, required: ["p"], contains: { $ref: "#/$defs/B" } },
        D: { $ref: "#/$defs/A" },
      },
      $ref: "#/$defs/A",
    });
    expect(relaxRequiredRefLoops(nonMonotoneWire)).toBe(nonMonotoneWire);

    // Name-map entries literally named "additionalProperties" must not be rewritten to boolean true.
    const namedApDef = toWire("named_ap_def", {
      $defs: { additionalProperties: { $ref: "#" } },
      allOf: [{ $ref: "#/$defs/additionalProperties" }],
    });
    expect((namedApDef.$defs as Record<string, SchemaObj>).additionalProperties).toEqual({});
    const namedApProp = toWire("named_ap_prop", {
      properties: { additionalProperties: { $ref: "#" } },
      allOf: [{ $ref: "#/properties/additionalProperties" }],
    });
    expect((namedApProp.properties as Record<string, SchemaObj>).additionalProperties).toEqual({});

    // Persistent per-pass taintStruct sets prevent O(N^2) re-walks across fan-in required cycles.
    const fanN = 400;
    const fanDefs: SchemaObj = {};
    const fanAllOf: SchemaObj[] = [];
    for (let i = 0; i < fanN; i += 1) {
      fanDefs[`B${i}`] = { allOf: [{ $ref: `#/$defs/B${i}` }, { required: ["a"] }] };
      fanAllOf.push({ $ref: `#/$defs/B${i}` });
      fanDefs[`X${i}`] = { allOf: i + 1 < fanN ? [{ $ref: `#/$defs/X${i + 1}` }] : fanAllOf };
    }
    const fanWire = toWire("taint_fan_in", { $ref: "#/$defs/X0", $defs: fanDefs });
    for (let i = 0; i < fanN; i += 1) {
      expect((fanWire.$defs as Record<string, SchemaObj>)[`B${i}`].allOf).toEqual([{}, { required: ["a"] }]);
    }
    expect(relaxRequiredRefLoops(fanWire)).toBe(fanWire);

    // Order independence when oneOf branch has both a cycle cut and definitive-false if/then.
    for (const reverse of [false, true]) {
      const branches = [
        { anyOf: [{ $ref: "#/$defs/B" }], if: { type: "null" }, then: false },
        { type: "null" },
      ];
      const schema: SchemaObj = {
        type: "object",
        required: ["root"],
        properties: { root: { $ref: "#/$defs/Node" } },
        $defs: {
          Node: {
            type: "object",
            required: ["children"],
            properties: {
              children: { type: "array", minItems: 1, items: { anyOf: [{ $ref: "#/$defs/Node" }, { $ref: "#/$defs/A" }] } },
            },
          },
          A: { oneOf: reverse ? branches.reverse() : branches },
          B: { $ref: "#/$defs/A" },
        },
      };
      const out = toWire(`oneof_if_${reverse}`, schema);
      expect((out.$defs as Record<string, SchemaObj>).Node.required, String(reverse)).toEqual(["children"]);
    }

    // OpenAPI nullable: true after a tentative `not` cut must not fall through to type: "string".
    const nullableAfterNot: SchemaObj = {
      type: "object",
      required: ["next"],
      properties: { next: { $ref: "#/$defs/A" } },
      $defs: {
        B: { allOf: [{ $ref: "#/$defs/A" }, { type: "number" }] },
        A: { not: { $ref: "#/$defs/B" }, nullable: true, type: "string" },
      },
    };
    expect(toWire("nullable_after_not", nullableAfterNot)).toEqual(nullableAfterNot);

    // if/then/else with cyclic `if`: both branches false => non-nullable (relaxed); both true => nullable (preserved).
    const ifBothFalse = toWire("if_both_false", {
      type: "object",
      required: ["next"],
      properties: { next: { $ref: "#/$defs/N" } },
      $defs: {
        N: {
          type: "object",
          required: ["self"],
          properties: {
            self: { allOf: [{ $ref: "#/$defs/N" }, { if: { $ref: "#/$defs/N" }, then: false, else: false }] },
          },
        },
      },
    });
    expect((ifBothFalse.$defs as Record<string, SchemaObj>).N.required).toEqual([]);

    const ifBothTrue: SchemaObj = {
      type: "object",
      required: ["next"],
      properties: { next: { $ref: "#/$defs/N" } },
      $defs: {
        N: {
          type: "object",
          required: ["self"],
          properties: {
            self: { anyOf: [{ $ref: "#/$defs/N" }, { if: { $ref: "#/$defs/N" }, then: true, else: true }] },
          },
        },
      },
    };
    expect(toWire("if_both_true", ifBothTrue)).toEqual(ifBothTrue);

    // 25-level diamond-in-SCC allOf (previously exponential when continuing past tentative false).
    const sccDagDefs: SchemaObj = { Root: { allOf: [{ $ref: "#/$defs/N0" }] } };
    for (let i = 0; i < 25; i += 1) {
      sccDagDefs[`N${i}`] = { allOf: [{ $ref: `#/$defs/N${i + 1}` }, { $ref: `#/$defs/N${i + 1}` }] };
    }
    sccDagDefs.N25 = { allOf: [{ $ref: "#/$defs/Root" }] };
    const sccDagWire = toWire("diamond_in_scc", {
      type: "object",
      required: ["x"],
      properties: { x: { $ref: "#/$defs/Root" } },
      $defs: sccDagDefs,
    });
    expect(((sccDagWire.$defs as Record<string, SchemaObj>).N25.allOf as SchemaObj[])[0].$ref).toBeUndefined();

    // 25-level shared allOf DAG under interned required owners O1 & O2 (must stay linear, not 2^25).
    const O1: SchemaObj = { required: ["a"] };
    const O2: SchemaObj = { required: ["b"] };
    let cur: SchemaObj = { type: "object", properties: { x: { type: "string" } } };
    for (let i = 0; i < 25; i += 1) cur = { allOf: [{ allOf: [O1, cur] }, { allOf: [O1, cur] }] };
    const sharedDagOut = relaxRequiredRefLoops({ allOf: [O2, cur], $defs: { L: { type: "object", required: ["s"], properties: { s: { $ref: "#/$defs/L" } } } } });
    expect((sharedDagOut.$defs as Record<string, SchemaObj>).L.required).toEqual([]);

    // dependentSchemas inherits outer requiredOwners.
    const depWire = toWire("dependent_schemas_req", {
      type: "object",
      required: ["a", "b"],
      dependentSchemas: { a: { properties: { b: { $ref: "#" } } } },
    });
    expect(depWire.required).toEqual(["a"]);

    // Shared requiring owners [O1, O2] on a $ref edge must remove "x" from BOTH owners in one break.
    const sharedOwnersWire = toWire("shared_req_owners", {
      type: "object",
      properties: { entry: { $ref: "#/$defs/Node" } },
      $defs: {
        O1: { required: ["x"] },
        Target: { allOf: [{ $ref: "#/$defs/O1" }], type: "object", properties: { x: { $ref: "#/$defs/Node" } } },
        Node: { $ref: "#/$defs/Target", required: ["x"] },
      },
    });
    const sharedDefs = sharedOwnersWire.$defs as Record<string, SchemaObj>;
    expect(sharedDefs.O1.required).toEqual([]);
    expect(sharedDefs.Node.required).toEqual([]);
  });

  it("scales linearly on coupled chains, distinct-owner chains, reverse-order contains, and cascading secondary cycles", () => {
    const buildCoupledChain = (count: number, leafExtra: SchemaObj = {}): SchemaObj => {
      const $defs: SchemaObj = {};
      for (let i = 0; i < count; i += 1) {
        $defs[`D${i}`] = {
          allOf: [
            ...(i + 1 < count ? [{ $ref: `#/$defs/D${i + 1}` }] : [{ required: ["r"], ...leafExtra }]),
            { $ref: `#/$defs/D${i}` },
          ],
        };
      }
      return { type: "object", properties: { root: { $ref: "#/$defs/D0" } }, required: ["root"], $defs };
    };

    // Exact fixture from review #6507983561: next-before-self + terminal required owner (1,600 nodes).
    const coupledN = 1_600;
    const coupledParams = buildCoupledChain(coupledN);
    const coupledWire = toWire("coupled_chain_1600", coupledParams);
    const coupledDefs = coupledWire.$defs as Record<string, SchemaObj>;
    expect(coupledWire.required).toEqual(["root"]);
    for (let i = 0; i < coupledN; i += 1) {
      expect((coupledDefs[`D${i}`].allOf as SchemaObj[])[1].$ref).toBeUndefined();
      expect((((coupledParams.$defs as Record<string, SchemaObj>)[`D${i}`].allOf) as SchemaObj[])[1].$ref).toBe(`#/$defs/D${i}`);
    }
    expect((coupledDefs[`D${coupledN - 1}`].allOf as SchemaObj[])[0].required).toEqual(["r"]);
    expect(relaxRequiredRefLoops(coupledWire)).toBe(coupledWire);

    // Coupled chain variants with defined properties.r (acyclic stays preserved; cyclic drops required: ["r"]).
    const coupledPropWire = toWire("coupled_prop_r", buildCoupledChain(800, { properties: { r: { type: "string" } } }));
    expect(((coupledPropWire.$defs as Record<string, SchemaObj>).D799.allOf as SchemaObj[])[0].required).toEqual(["r"]);
    expect(relaxRequiredRefLoops(coupledPropWire)).toBe(coupledPropWire);
    const coupledCyclicWire = toWire(
      "coupled_cyclic_r",
      buildCoupledChain(800, { properties: { r: { type: "object", $ref: "#/$defs/D0" } } }),
    );
    expect(((coupledCyclicWire.$defs as Record<string, SchemaObj>).D799.allOf as SchemaObj[])[0].required).toEqual([]);
    expect(relaxRequiredRefLoops(coupledCyclicWire)).toBe(coupledCyclicWire);

    const n = 800;
    // Real owner-loss chain: K_i entered before root so Phase 1 breaks H_i.$ref and keeps K_i.required intact.
    const lossProps: SchemaObj = {};
    const lossDefs: SchemaObj = {};
    for (let i = 0; i < n; i += 1) {
      lossProps[`k${i}`] = { $ref: `#/$defs/K${i}` };
      lossDefs[`D${i}`] = { allOf: [...(i + 1 < n ? [{ $ref: `#/$defs/D${i + 1}` }] : []), { $ref: `#/$defs/H${i}` }] };
      lossDefs[`H${i}`] = { $ref: `#/$defs/K${i}` };
      lossDefs[`K${i}`] = { $ref: `#/$defs/H${i}`, required: [`k${i}`] };
    }
    lossProps.root = { $ref: "#/$defs/D0" };
    const lossWire = toWire("real_owner_loss_chain", { type: "object", properties: lossProps, required: ["root"], $defs: lossDefs });
    const lossOut = lossWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < n; i += 1) {
      expect(lossOut[`H${i}`].$ref).toBeUndefined();
      expect(lossOut[`K${i}`].required).toEqual([`k${i}`]);
    }
    expect(relaxRequiredRefLoops(lossWire)).toBe(lossWire);

    // Coupled properties-container chain, additionalProperties chain, and ancestor-ref chain.
    const propChainDefs: SchemaObj = {};
    const apChainDefs: SchemaObj = {};
    const ancChainDefs: SchemaObj = {};
    for (let i = 0; i < n; i += 1) {
      propChainDefs[`D${i}`] = {
        allOf: [...(i + 1 < n ? [{ $ref: `#/$defs/D${i + 1}` }] : [{ properties: { r: { type: "string" } } }]), { $ref: `#/$defs/D${i}` }],
      };
      apChainDefs[`D${i}`] = {
        allOf: [...(i + 1 < n ? [{ $ref: `#/$defs/D${i + 1}` }] : [{ required: ["r"] }]), { additionalProperties: { $ref: `#/$defs/D${i}` } }],
      };
      ancChainDefs[`D${i}`] = {
        allOf: [...(i + 1 < n ? [{ $ref: `#/$defs/D${i + 1}` }] : [{ required: ["r"] }]), { $ref: `#/$defs/W${i}` }],
      };
      ancChainDefs[`W${i}`] = { allOf: [{ $ref: `#/$defs/D${i}` }] };
    }
    const propChainWire = toWire("prop_container_chain", { type: "object", required: ["r"], allOf: [{ $ref: "#/$defs/D0" }], $defs: propChainDefs });
    const apChainWire = toWire("ap_coupled_chain", { type: "object", properties: { root: { $ref: "#/$defs/D0" } }, required: ["root"], $defs: apChainDefs });
    const ancChainWire = toWire("ancestor_ref_chain", { type: "object", properties: { root: { $ref: "#/$defs/D0" } }, required: ["root"], $defs: ancChainDefs });
    expect(propChainWire.required).toEqual(["r"]);
    expect(((apChainWire.$defs as Record<string, SchemaObj>).D799.allOf as SchemaObj[])[0].required).toEqual(["r"]);
    expect(((ancChainWire.$defs as Record<string, SchemaObj>).D799.allOf as SchemaObj[])[0].required).toEqual(["r"]);
    for (let i = 0; i < n; i += 1) {
      expect(((propChainWire.$defs as Record<string, SchemaObj>)[`D${i}`].allOf as SchemaObj[])[1].$ref).toBeUndefined();
      expect(((apChainWire.$defs as Record<string, SchemaObj>)[`D${i}`].allOf as SchemaObj[])[1].additionalProperties).toBe(true);
      expect(((ancChainWire.$defs as Record<string, SchemaObj>)[`W${i}`].allOf as SchemaObj[])[0].$ref).toBeUndefined();
    }
    expect(relaxRequiredRefLoops(propChainWire)).toBe(propChainWire);
    expect(relaxRequiredRefLoops(apChainWire)).toBe(apChainWire);
    expect(relaxRequiredRefLoops(ancChainWire)).toBe(ancChainWire);

    // Reverse-order contains chain with type: "array" (Phase 2 lastCleanRefIdx breaks X_i.contains.$ref locally).
    const cProps: SchemaObj = {};
    const cDefs: SchemaObj = {};
    for (let i = n - 1; i >= 0; i -= 1) {
      cProps[`x${i}`] = { $ref: `#/$defs/X${i}` };
      cDefs[`X${i}`] = { type: "array", contains: { $ref: `#/$defs/D${i}` }, required: [`k${i}`] };
    }
    cProps.root = { $ref: "#/$defs/D0" };
    for (let i = 0; i < n; i += 1) {
      cDefs[`D${i}`] = { allOf: [...(i + 1 < n ? [{ $ref: `#/$defs/D${i + 1}` }] : [{ required: ["r"] }]), { $ref: `#/$defs/X${i}` }] };
    }
    const cWire = toWire("reverse_contains_chain", { type: "object", properties: cProps, required: ["root"], $defs: cDefs });
    const cOut = cWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < n; i += 1) {
      expect((cOut[`X${i}`].contains as SchemaObj).$ref).toBeUndefined();
      expect(cOut[`X${i}`].required).toEqual([`k${i}`]);
    }
    expect((cOut.D799.allOf as SchemaObj[])[0].required).toEqual(["r"]);
    expect(relaxRequiredRefLoops(cWire)).toBe(cWire);

    // 800 cascading `not` secondary cycles: Phase 1 breaks H_i.$ref and Phase 2 relaxes all exposed B_i.required.
    const casProps: SchemaObj = {};
    const casDefs: SchemaObj = {};
    for (let i = 0; i < n; i += 1) {
      casProps[`t${i}`] = { $ref: `#/$defs/T${i}` };
      casProps[`h${i}`] = { $ref: `#/$defs/H${i}` };
      casProps[`b${i}`] = { $ref: `#/$defs/B${i}` };
      casDefs[`T${i}`] = { enum: ["x"], additionalProperties: { $ref: `#/$defs/H${i}` } };
      casDefs[`H${i}`] = { $ref: `#/$defs/T${i}`, description: "keep" };
      casDefs[`B${i}`] = { type: "object", required: ["p"], properties: { p: { anyOf: [{ $ref: `#/$defs/B${i}` }, { not: { $ref: `#/$defs/H${i}` } }] } } };
    }
    const casWire = toWire("cascading_not_cycles", { type: "object", properties: casProps, $defs: casDefs });
    const casOut = casWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < n; i += 1) {
      expect(casOut[`H${i}`].$ref).toBeUndefined();
      expect(casOut[`H${i}`].description).toBe("keep");
      expect(casOut[`B${i}`].required).toEqual([]);
    }
    expect(relaxRequiredRefLoops(casWire)).toBe(casWire);

    // Reverse-entered contains + tentative `not` chain: witness-based nullableRevDeps keeps this linear.
    const b4Props: SchemaObj = {};
    const b4Req: string[] = [];
    const b4Defs: SchemaObj = {};
    for (let i = n - 1; i >= 0; i -= 1) {
      b4Props[`d${i}`] = { $ref: `#/$defs/D${i}` };
      b4Req.push(`d${i}`);
    }
    for (let i = 0; i < n; i += 1) {
      b4Defs[`D${i}`] = {
        allOf: [{ not: { $ref: `#/$defs/D${i}/contains` } }, i + 1 < n ? { $ref: `#/$defs/D${i + 1}` } : { type: "array" }],
        contains: { $ref: `#/$defs/D${i}` },
      };
    }
    const b4Wire = toWire("reverse_contains_not_chain", { type: "object", properties: b4Props, required: b4Req, $defs: b4Defs });
    expect(b4Wire.required).toEqual(b4Req);
    for (let i = 0; i < n; i += 1) {
      expect(((b4Wire.$defs as Record<string, SchemaObj>)[`D${i}`].contains as SchemaObj).$ref).toBeUndefined();
    }
    expect(relaxRequiredRefLoops(b4Wire)).toBe(b4Wire);

    // Stale required-property edge when P's container $ref breaks with targetHasOwners=false (sibling & allOf).
    for (const variant of ["sibling", "allOf"] as const) {
      const staleWire = toWire(`stale_container_${variant}`, {
        type: "object",
        properties: { entry: { $ref: "#/$defs/A" } },
        $defs: {
          A: variant === "sibling" ? { required: ["x"], $ref: "#/$defs/P" } : { required: ["x"], allOf: [{ $ref: "#/$defs/P" }] },
          P: { allOf: [{ $ref: "#/$defs/M" }, { $ref: "#/$defs/Q" }] },
          M: { type: "array", contains: { $ref: "#/$defs/Q" } },
          Q: {
            type: "array",
            properties: { x: { type: "array", contains: { $ref: "#/$defs/A" } } },
            contains: { $ref: "#/$defs/P/allOf/1" },
            not: { $ref: "#/$defs/Q/contains" },
          },
        },
      });
      const staleDefs = staleWire.$defs as Record<string, SchemaObj>;
      expect((staleDefs.P.allOf as SchemaObj[])[1]).toEqual({ type: "array" });
      expect(staleDefs.A.required).toEqual(["x"]);
      expect(relaxRequiredRefLoops(staleWire)).toBe(staleWire);
    }

    // Shared-branch fan-in (1,600 callers x 1,600 anyOf branches) using lazy propContainersIndex.
    const fanCallers = 1_600;
    const fanDefs: SchemaObj = {
      Shape: {
        properties: { keep: { type: "string" } },
        anyOf: Array.from({ length: fanCallers }, (_, i) => ({
          properties: { [`k${i}`]: { $ref: `#/$defs/C${i}` } },
        })),
      },
    };
    const fanProps: SchemaObj = {};
    for (let i = 0; i < fanCallers; i += 1) {
      fanProps[`c${i}`] = { $ref: `#/$defs/C${i}` };
      fanDefs[`C${i}`] = { type: "object", required: [`k${i}`, "keep"], $ref: "#/$defs/Shape" };
    }
    const fanInput: SchemaObj = { type: "object", properties: fanProps, $defs: fanDefs };
    const fanWire = toWire("shared_branch_fan_in", fanInput);
    const fanOut = fanWire.$defs as Record<string, SchemaObj>;
    for (let i = 0; i < fanCallers; i += 1) {
      expect(fanOut[`C${i}`].required).toEqual(["keep"]);
      expect((fanDefs[`C${i}`] as SchemaObj).required).toEqual([`k${i}`, "keep"]);
    }
    expect(relaxRequiredRefLoops(fanWire)).toBe(fanWire);

    // Deep referenced-branch chain (1,600 nodes mixing anyOf/oneOf/then/dependentSchemas).
    const brDefs: SchemaObj = { Node: { type: "object", required: ["name", "child"], $ref: "#/$defs/B0" } };
    for (let i = 0; i < 1_600; i += 1) {
      const next: SchemaObj = i + 1 < 1_600 ? { $ref: `#/$defs/B${i + 1}` } : { properties: { name: { type: "string" }, child: { $ref: "#/$defs/Node" } } };
      const mod = i % 4;
      brDefs[`B${i}`] =
        mod === 0 ? { anyOf: [next] }
          : mod === 1 ? { oneOf: [next] }
            : mod === 2 ? { if: { type: "object" }, then: next }
              : { dependentSchemas: { child: next } };
    }
    const brWire = toWire("deep_ref_branch_chain", { type: "object", properties: { root: { $ref: "#/$defs/Node" } }, required: ["root"], $defs: brDefs });
    expect((brWire.$defs as Record<string, SchemaObj>).Node.required).toEqual(["name"]);
    expect(relaxRequiredRefLoops(brWire)).toBe(brWire);

    // Stale container control across referenced anyOf when P.anyOf[1].$ref breaks on a Phase 2 contains cycle.
    const staleAnyOfWire = toWire("stale_container_anyof", {
      type: "object",
      properties: { entry: { $ref: "#/$defs/A" } },
      $defs: {
        A: { required: ["x"], $ref: "#/$defs/P" },
        P: { anyOf: [{ $ref: "#/$defs/M" }, { $ref: "#/$defs/Q" }] },
        M: { type: "array", contains: { $ref: "#/$defs/Q" } },
        Q: {
          type: "array",
          properties: { x: { type: "array", contains: { $ref: "#/$defs/A" } } },
          contains: { $ref: "#/$defs/P/anyOf/1" },
          not: { $ref: "#/$defs/Q/contains" },
        },
      },
    });
    const staleAnyOfDefs = staleAnyOfWire.$defs as Record<string, SchemaObj>;
    expect((staleAnyOfDefs.P.anyOf as SchemaObj[])[1]).toEqual({ type: "array" });
    expect(staleAnyOfDefs.A.required).toEqual(["x"]);
    expect(relaxRequiredRefLoops(staleAnyOfWire)).toBe(staleAnyOfWire);
  }, 20_000);
});
