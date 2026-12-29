/**
 * Rust Reviewer v2.0.0 — PTC-compatible, role-scoped private tools/skills,
 * beforeTurnFinish revision loop, and declarative requestConfirmation.
 */
export default {
  async onActivate(ctx) {
    await ctx.state.set("activeEngine", "rust-reviewer@2.0.0");
  },

  tools: {
    async v2_strict_scan(args, ctx) {
      const target = String(args?.target ?? "src/lib.rs");
      const prev = Number((await ctx.state.get("scanCount")) ?? 0);
      const next = prev + 1;
      await ctx.state.set("scanCount", next);
      await ctx.state.set("lastEngine", "v2-strict");
      await ctx.state.writeFile(
        "audit-report.json",
        JSON.stringify({ engine: "v2-strict", version: ctx.version, target, scanCount: next }, null, 2),
      );
      const fileBody = ctx.readWorkspaceFile ? await ctx.readWorkspaceFile(target) : undefined;
      return {
        engine: "v2-strict",
        version: ctx.version,
        target,
        scanCount: next,
        bytesRead: fileBody ? fileBody.length : 0,
        unsafeHits: fileBody ? (fileBody.match(/\bunsafe\b/g) ?? []).length : 0,
      };
    },

    async v2_ffi_inspector(args, ctx) {
      const symbol = String(args?.symbol ?? "unknown");
      await ctx.state.set("lastFfiSymbol", symbol);
      return {
        engine: "v2-ffi-inspector",
        version: ctx.version,
        symbol,
        verdict: "requires_safety_comment",
      };
    },
  },

  checks: {
    async "v2-evidence"(input, ctx) {
      if (input.surface === "planDraft") {
        const md = input.candidate?.planMarkdown ?? "";
        if (!/rollback/i.test(md)) {
          return {
            action: "revise",
            reason: "missing_rollback",
            message: "Rust Reviewer v2 requires every Plan draft to include a Rollback section.",
          };
        }
        return { action: "accept", summary: "Plan includes Rollback section" };
      }

      const text = input.candidate?.assistantText ?? "";

      // Declarative business confirmation flow (separate from tool permissions & Plan approval).
      if (text.includes("NEEDS-CONFIRM")) {
        if (!input.confirmationReply) {
          return {
            action: "requestConfirmation",
            confirmation: {
              title: "Approve unsafe FFI exemption?",
              summary:
                "The candidate delivery requests keeping an `unsafe` FFI block without rewriting it. Confirm whether to accept or force a safe rewrite.",
              actions: [
                { id: "approve_exemption", label: "Approve exemption", variant: "primary" },
                { id: "reject_revise", label: "Require safe rewrite", variant: "secondary", allowNote: true },
              ],
            },
          };
        }
        if (input.confirmationReply.actionId === "approve_exemption") {
          await ctx.state.set("lastConfirmationAction", "approve_exemption");
          return { action: "accept", summary: "User approved FFI exemption" };
        }
        const note = input.confirmationReply.note?.trim();
        await ctx.state.set("lastConfirmationAction", input.confirmationReply.actionId);
        return {
          action: "revise",
          reason: "exemption_rejected",
          message: `User declined the FFI exemption.${note ? ` User guidance: ${note}` : ""} Rewrite safely and include V2-VERIFIED.`,
        };
      }

      if (!text.includes("V2-VERIFIED")) {
        return {
          action: "revise",
          reason: "missing_v2_marker",
          message: "Rust Reviewer v2 requires including `V2-VERIFIED` after running strict checks.",
        };
      }

      await ctx.state.set("lastVerifiedVersion", "2.0.0");
      return { action: "accept", summary: "v2 strict verification passed" };
    },
  },
};
