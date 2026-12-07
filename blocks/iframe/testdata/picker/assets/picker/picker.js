// Show the values the runbook sends. Other frames can post to this page too,
// so take them only from the runbook, which posts as the page's parent.
window.addEventListener("message", (event) => {
  if (event.source !== parent) return
  if (event.data && event.data.type === "runbooks:inputs") {
    document.getElementById("inputs").textContent = JSON.stringify(event.data.inputs)
  }
})
parent.postMessage({ type: "runbooks:get-inputs" }, "*")

// Each pick sets one of the block's outputs.
for (const button of document.querySelectorAll("[data-region], [data-zone]")) {
  button.addEventListener("click", () => {
    const outputs = button.dataset.region
      ? { region: button.dataset.region }
      : { zone: button.dataset.zone }
    parent.postMessage({ type: "runbooks:set-outputs", outputs }, "*")
    document.getElementById("status").textContent = `Picked ${JSON.stringify(outputs)}.`
  })
}
