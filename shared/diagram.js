// Mermaid rendering shared by the web player and the extension (expects window.mermaid from vendor/).
let initialized = false;
let counter = 0;

export async function renderMermaid(container, source) {
  if (!window.mermaid) throw new Error('Mermaid is not loaded');
  if (!initialized) {
    window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default' });
    initialized = true;
  }
  const { svg } = await window.mermaid.render(`tna-diagram-${++counter}`, source);
  container.innerHTML = svg;
}
