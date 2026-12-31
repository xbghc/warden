/** A step is named by the class of its group in the picture. */
export type PlanHostMessage =
  | { type: 'draw'; svg: string; steps: { step: string; title: string }[]; selected?: string }
  | { type: 'select'; step?: string }
  | { type: 'problem'; message: string };

export type PlanClientMessage = { type: 'ready' } | { type: 'open'; step: string };
