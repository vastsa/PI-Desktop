module.exports = {
  onLoad: () => pi.commands.register({
    id: "example.code-review.help",
    title: "How to review code",
    run: () => pi.ui.showToast("Type /review to add a code review prompt to your draft."),
  }),
};
