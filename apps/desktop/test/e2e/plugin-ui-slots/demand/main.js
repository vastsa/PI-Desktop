module.exports = {
  onLoad: () => pi.commands.register({
    id: "lab.demand.run",
    title: "Run demand command",
    run: () => pi.ui.showToast("Demand command ran"),
  }),
};
