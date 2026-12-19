/**
 * Release Checklist v1.2.0 — latest version in a second concurrent plugin.
 */
export default {
  async onActivate(ctx) {
    await ctx.state.set("guardVersion", "1.2.0");
  },

  tools: {
    async check_changelog(args, ctx) {
      const release = String(args?.release ?? "1.2.0");
      const changelog = ctx.readWorkspaceFile ? await ctx.readWorkspaceFile("CHANGELOG.md") : undefined;
      const hasEntry = Boolean(changelog && changelog.includes(release));
      await ctx.state.set("checkedRelease", release);
      await ctx.state.set("changelogMatched", hasEntry);
      await ctx.state.writeFile(
        "release-audit.json",
        JSON.stringify({ plugin: ctx.pluginId, version: ctx.version, release, hasEntry }, null, 2),
      );
      return { guard: "release-guard", version: ctx.version, release, hasEntry };
    },
  },

  checks: {
    async "release-gate"(input, ctx) {
      const text = input.candidate?.assistantText ?? "";
      if (text.includes("BLOCK-RELEASE")) {
        return {
          action: "blocked",
          reason: "Release freeze is active; deployment blocked by Release Guard.",
          details: "Remove BLOCK-RELEASE or wait until the freeze window closes.",
        };
      }
      if (!text.includes("RELEASE-OK")) {
        return {
          action: "revise",
          reason: "missing_release_marker",
          message: "Release Guard v1.2.0 requires including `RELEASE-OK` once changelog verification succeeds.",
        };
      }
      await ctx.state.set("lastVerifiedGuardVersion", "1.2.0");
      return { action: "accept", summary: "Release Guard v1.2.0 approved delivery" };
    },
  },
};
