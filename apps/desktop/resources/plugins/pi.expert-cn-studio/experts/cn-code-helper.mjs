export default {
  async onActivate(ctx) {
    await ctx.state.set("activeExpert", "cn-code-helper@1.0.0");
  },
};
