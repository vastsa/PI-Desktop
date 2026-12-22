/**
 * Release Checklist v1.0.0 — legacy version retained alongside v1.2.0.
 */
export default {
  async onActivate(ctx) {
    await ctx.state.set("guardVersion", "1.0.0");
  },

  tools: {
    async check_changelog(args, ctx) {
      const release = String(args?.release ?? "0.0.0");
      await ctx.state.set("checkedRelease", release);
      return { guard: "release-guard", version: ctx.version, release, legacy: true };
    },
  },

  checks: {
    async "release-gate"(input, ctx) {
      const text = input.candidate?.assistantText ?? "";
      if (!text.includes("RELEASE-V1-OK")) {
        return {
          action: "revise",
          reason: "missing_release_v1_marker",
          message: "Include `RELEASE-V1-OK` in your v1.0.0 release summary.",
        };
      }
      await ctx.state.set("lastVerifiedGuardVersion", "1.0.0");
      return { action: "accept" };
    },
  },
};
