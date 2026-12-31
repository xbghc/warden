import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parsePlan, samePlanStep } from '@warden/shared';
import type { Plan, PlanNote, PlanStep } from '@warden/shared';
import { resolveInRoot } from './edits/session.js';
import { WardenError } from './errors.js';

export interface PlanFile extends Plan {
  /** Relative to the folder, with forward slashes. */
  file: string;
  text: string;
}

const MAX_PLAN_BYTES = 1_000_000;

/** Reads a saved plan. `file` is absolute, or relative to the folder. */
export async function loadPlan(folder: string, file: string): Promise<PlanFile> {
  const { absolute, relative } = await resolveInRoot(folder, file);
  if (path.extname(relative).toLowerCase() !== '.d2') throw new WardenError(400, `${relative} is not a D2 file.`, 'plan_invalid');
  const saved = await readFile(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new WardenError(404, `${relative} does not exist.`, 'plan_not_found');
    throw error;
  });
  if (saved.length > MAX_PLAN_BYTES) throw new WardenError(400, `${relative} is too large to be a plan.`, 'plan_invalid');
  const text = saved.toString('utf8');
  return { ...parsePlan(text), file: relative, text };
}

export interface PlanTask {
  title: string;
  prompt: string;
  /** The task may not propose edits to it. */
  planFile: string;
}

/** The task that carries out a step. Any step that is not done can start: the order is the user's to follow. */
export function planTask(plan: Omit<PlanFile, 'text'>, stepId: string): PlanTask {
  const step = plan.steps.find((row) => samePlanStep(row.id, stepId));
  if (!step && plan.notes.some((note) => samePlanStep(note.id, stepId))) {
    throw new WardenError(409, `"${stepId}" is a note, not a step. Give it a box, such as "shape: rectangle", to make it one.`, 'plan_step_note');
  }
  if (!step) {
    const known = plan.steps.map((row) => row.id).join(', ');
    throw new WardenError(404, `${plan.file} has no step "${stepId}".${known ? ` Its steps are ${known}.` : ''}`, 'plan_step_not_found');
  }
  const broken = plan.problems.find((problem) => problem.kind === 'syntax');
  if (broken) throw new WardenError(409, `Fix line ${broken.line + 1} of ${plan.file} first: ${broken.message}`, 'plan_invalid');
  if (step.done) throw new WardenError(409, `"${step.id}" is marked done. To do it again, remove its class "done" first.`, 'plan_step_done');
  return {
    // The label is the user's own name for the work; cut between characters, not inside one.
    title: [...step.label].slice(0, 100).join(''),
    prompt: planPrompt(plan, step),
    planFile: plan.file,
  };
}

function planPrompt(plan: Omit<PlanFile, 'text'>, step: PlanStep): string {
  const sections = [`Propose edits that carry out one step of the plan in ${plan.file}:`, `${step.id}: ${step.label}`];
  if (step.details) sections.push(step.details);
  for (const group of step.groups) sections.push(`This step is part of: ${group.label}${group.details ? `\n${group.details}` : ''}`);
  const quote = (title: string, notes: PlanNote[]) => {
    if (notes.length > 0) sections.push(`${title}\n\n${notes.map((note) => note.text).join('\n\n')}`);
  };
  quote(
    "The user's notes on this step:",
    plan.notes.filter((note) => note.steps?.includes(step.id)),
  );
  quote(
    "The user's notes on the whole plan:",
    plan.notes.filter((note) => !note.steps),
  );
  const row = (other: PlanStep) => {
    const order = step.after.includes(other.id) ? ' (comes before this step)' : other.after.includes(step.id) ? ' (comes after this step)' : '';
    return `- ${other.id}: ${other.label}${order}`;
  };
  const others = plan.steps.filter((other) => other !== step);
  const done = others.filter((other) => other.done);
  const open = others.filter((other) => !other.done);
  if (done.length > 0) sections.push(`These steps are done, and their changes are in the files:\n${done.map(row).join('\n')}`);
  if (open.length > 0) sections.push(`These steps are not done and not part of this task. Leave their work out:\n${open.map(row).join('\n')}`);
  sections.push(`The plan belongs to the user. Do not propose edits to ${plan.file}.`);
  return sections.join('\n\n');
}
