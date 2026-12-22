/**
 * Cargo Release v1.0.0 — demonstrates smooth non-breaking auto-upgrade when a
 * future plugin release replaces `1.0.0` with `2.0.0` as the sole version.
 */
export default {
  async onActivate(ctx) {
    await ctx.state.set("cargoReleaseVersion", ctx.version);
  },

  tools: {
    async cargo_crate_check(args, ctx) {
      const crateName = String(args?.crate ?? "host-core");
      await ctx.state.set("lastCrate", crateName);
      return { engine: "cargo-release-v1", version: ctx.version, crate: crateName, ready: true };
    },
  },

  checks: {
    async "cargo-release-gate"(input, ctx) {
      const text = input.candidate?.assistantText ?? "";
      if (!text.includes("CARGO-V1-OK")) {
        return {
          action: "revise",
          reason: "missing_cargo_v1_marker",
          message: "Include `CARGO-V1-OK` in the release summary.",
        };
      }
      await ctx.state.set("lastVerifiedCargoVersion", ctx.version);
      return { action: "accept" };
    },
  },
};
