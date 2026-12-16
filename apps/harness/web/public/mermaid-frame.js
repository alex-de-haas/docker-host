// Runs inside the diagram's opaque-origin frame. Only its size or failure leaves the frame.
async function renderDiagram() {
  const diagram = document.getElementById("diagram");
  const code = document.getElementById("source").textContent;
  const mermaid = window.mermaid;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: document.body.dataset.theme,
  });
  const { svg } = await mermaid.render("mermaid-svg", code);
  diagram.innerHTML = svg;
  const graphic = diagram.querySelector("svg");
  // Keep labels legible on a narrow panel. The diagram scrolls at its natural width.
  if (graphic.viewBox.baseVal.width > 0) {
    graphic.style.width = graphic.viewBox.baseVal.width + "px";
    graphic.style.maxWidth = "none";
  }
  diagram.addEventListener("click", event => {
    if (event.target.closest("a")) event.preventDefault();
  });
  const reportSize = () => {
    parent.postMessage({ type: "mermaid-size", height: diagram.getBoundingClientRect().height }, "*");
  };
  new ResizeObserver(reportSize).observe(diagram);
  reportSize();
}

renderDiagram().catch(() => parent.postMessage({ type: "mermaid-error" }, "*"));
