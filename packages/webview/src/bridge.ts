import type { AcpAction, AcpModel } from '@warden/shared';

interface Host {
  postMessage(message: unknown): void;
}
declare function acquireVsCodeApi(): Host;
const host = acquireVsCodeApi();
export const bridge = {
  ready: () => host.postMessage({ type: 'ready' }),
  acpAction: (model: AcpModel, action: AcpAction) => host.postMessage({ type: 'acp-action', panelId: model.panelId, action }),
};
