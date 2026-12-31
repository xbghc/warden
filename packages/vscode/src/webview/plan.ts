import type { PlanClientMessage, PlanHostMessage } from './plan-protocol.js';

declare function acquireVsCodeApi(): { postMessage(message: PlanClientMessage): void };

const vscode = acquireVsCodeApi();
const picture = document.getElementById('picture')!;
const problem = document.getElementById('problem')!;

function group(step: string): SVGGElement | undefined {
  // Base64 padding is not a valid selector, so the class list is asked directly.
  return [...picture.querySelectorAll<SVGGElement>('g')].find((node) => node.classList.contains(step));
}

function select(step: string | undefined) {
  for (const node of picture.querySelectorAll('.warden-selected')) node.classList.remove('warden-selected');
  const node = step ? group(step) : undefined;
  node?.classList.add('warden-selected');
  node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function draw(message: Extract<PlanHostMessage, { type: 'draw' }>) {
  picture.innerHTML = message.svg;
  const svg = picture.querySelector('svg');
  // D2 leaves the size open; a small plan should not grow to fill the editor.
  if (svg) svg.style.maxWidth = `${svg.viewBox.baseVal.width}px`;
  for (const { step, title } of message.steps) {
    const node = group(step);
    if (!node) continue;
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    label.textContent = title;
    node.prepend(label);
    node.classList.add('warden-step');
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'button');
    const open = () => vscode.postMessage({ type: 'open', step });
    node.addEventListener('click', open);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') open();
    });
  }
  select(message.selected);
}

window.addEventListener('message', ({ data }: MessageEvent<PlanHostMessage>) => {
  if (data.type === 'select') {
    select(data.step);
    return;
  }
  problem.hidden = data.type === 'draw';
  if (data.type === 'draw') draw(data);
  else problem.textContent = data.message;
});
vscode.postMessage({ type: 'ready' });
