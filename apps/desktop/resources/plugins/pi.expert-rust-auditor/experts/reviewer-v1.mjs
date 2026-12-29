/**
 * Rust Reviewer v1.0.0 — retained for historical sessions after a breaking v2 release.
 */
export default {
  async onActivate(ctx) {
    await ctx.state.set("activeEngine", "rust-reviewer@1.0.0");
  },

  tools: {
    async v1_legacy_scan(args, ctx) {
      const target = String(args?.target ?? "src/lib.rs");
      const prev = Number((await ctx.state.get("scanCount")) ?? 0);
      const next = prev + 1;
      await ctx.state.set("scanCount", next);
      await ctx.state.set("lastEngine", "v1-legacy");
      await ctx.state.writeFile("last-scan.txt", `engine=v1-legacy\ntarget=${target}\ncount=${next}\n`);
      const fileBody = ctx.readWorkspaceFile ? await ctx.readWorkspaceFile(target) : undefined;
      return {
        engine: "v1-legacy",
        version: ctx.version,
        target,
        scanCount: next,
        bytesRead: fileBody ? fileBody.length : 0,
      };
    },
  },

  checks: {
    async "v1-stamp"(input, ctx) {
      const text = input.candidate?.assistantText ?? "";
      if (!text.includes("V1-AUDITED")) {
        return {
          action: "revise",
          reason: "missing_v1_marker",
          message: "Rust Reviewer v1 requires including `V1-AUDITED` in your final answer.",
        };
      }
      await ctx.state.set("lastVerifiedVersion", "1.0.0");
      return { action: "accept", summary: "v1 audit stamp verified" };
    },
  },
};
