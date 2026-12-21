async function checkTarget({ github, context }) {
  if (context.eventName === "issues" && context.payload.action === "opened") return;
  const inputs = context.payload.inputs;
  if (context.eventName !== "workflow_dispatch" || inputs?.apply !== "true") {
    throw new Error("Manual triage requires explicit approval to apply changes");
  }
  const number = Number(inputs.issue_number);
  if (!/^[1-9]\d*$/.test(inputs.issue_number) || !Number.isSafeInteger(number)) {
    throw new Error("Applying triage requires a positive issue number");
  }
  const { data } = await github.rest.issues.get({ ...context.repo, issue_number: number });
  if (data.pull_request) throw new Error("Triage requires an issue, not a pull request");
}

module.exports = { checkTarget };
