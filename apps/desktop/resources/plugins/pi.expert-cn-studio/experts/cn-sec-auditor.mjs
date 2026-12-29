export default {
  async onActivate(ctx) {
    await ctx.state.set("activeExpert", "cn-sec-auditor@1.0.0");
  },
  tools: {
    async sec_quick_check(args, ctx) {
      const scope = String(args?.scope ?? "workspace");
      const count = Number((await ctx.state.get("checksRun")) ?? 0) + 1;
      await ctx.state.set("checksRun", count);
      await ctx.state.set("lastScope", scope);
      return {
        expert: "安全审计专家",
        version: ctx.version,
        scope,
        checksRun: count,
        findings: ["Verify token entropy in src/auth.ts", "Ensure FFI null-pointer guards in src/ffi.rs"],
      };
    },
  },
};
