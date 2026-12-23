export const WARDEN_PLAN_PATH = 'warden:plan.md';

export function isPlanPath(value: unknown): value is typeof WARDEN_PLAN_PATH {
  return value === WARDEN_PLAN_PATH;
}

export function formatPlanLabel(branch: string | null): string {
  return branch ? `Plan (${branch})` : 'Plan';
}

export interface PlanStep {
  /** 1-based line number of the checklist item in the Markdown document. */
  line: number;
  checked: boolean;
  /** Step text after the `- [ ]` or `- [x]` marker. */
  text: string;
}

export interface PlanSection {
  heading?: string;
  notes?: string;
  steps: PlanStep[];
}

export interface ParsedPlanDocument {
  title: string;
  summary?: string;
  sections: PlanSection[];
  totalSteps: number;
  completedSteps: number;
}

const fencePattern = /^(\s*)(`{3,}|~{3,})/;
const h1Pattern = /^#\s+(.+?)\s*#*$/;
const subheadingPattern = /^#{2,6}\s+(.+?)\s*#*$/;
const stepPattern = /^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.*)$/;
const planStepPromptHeader = /^Implement this planned step and mark it complete \(\[x\]\) in warden:plan\.md:\r?\n\r?\n-\s+\[\s\]\s+([^\r\n]+)/;

export function normalizePlanStepKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function formatPlanStepPrompt(stepText: string): string {
  return `Implement this planned step and mark it complete ([x]) in ${WARDEN_PLAN_PATH}:\n\n- [ ] ${stepText.trim()}`;
}

export function extractPlanStepTitle(rawPrompt: string): string | undefined {
  const match = planStepPromptHeader.exec(rawPrompt.trim());
  if (!match) return undefined;
  const cleaned = match[1]!
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 120) : undefined;
}

/**
 * Parses a branch Markdown plan into a title, summary prose, grouped sections and checklist steps,
 * ignoring headings and task markers inside fenced code blocks.
 */
export function parsePlanDocument(markdown: string): ParsedPlanDocument {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let title: string | undefined;
  const summaryLines: string[] = [];
  const sections: PlanSection[] = [];
  let currentSection: { heading?: string; noteLines: string[]; steps: PlanStep[] } | undefined;
  let seenBodyStart = false;
  let activeFence: { char: string; length: number } | undefined;
  let totalSteps = 0;
  let completedSteps = 0;

  const flushSection = () => {
    if (!currentSection) return;
    const notes = currentSection.noteLines.join('\n').trim();
    if (currentSection.heading || notes || currentSection.steps.length > 0) {
      sections.push({
        ...(currentSection.heading ? { heading: currentSection.heading } : {}),
        ...(notes ? { notes } : {}),
        steps: currentSection.steps,
      });
    }
    currentSection = undefined;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    const fenceMatch = fencePattern.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const char = marker[0]!;
      if (!activeFence) {
        activeFence = { char, length: marker.length };
      } else if (activeFence.char === char && marker.length >= activeFence.length && rawLine.slice(fenceMatch[0].length).trim() === '') {
        activeFence = undefined;
      }
      if (currentSection) currentSection.noteLines.push(rawLine);
      else if (seenBodyStart || title !== undefined) summaryLines.push(rawLine);
      continue;
    }

    if (activeFence) {
      if (currentSection) currentSection.noteLines.push(rawLine);
      else summaryLines.push(rawLine);
      continue;
    }

    const h1Match = !seenBodyStart && title === undefined ? h1Pattern.exec(rawLine.trim()) : null;
    if (h1Match) {
      title = h1Match[1]!.trim();
      continue;
    }

    const subMatch = subheadingPattern.exec(rawLine.trim());
    if (subMatch) {
      seenBodyStart = true;
      flushSection();
      currentSection = { heading: subMatch[1]!.trim(), noteLines: [], steps: [] };
      continue;
    }

    const stepMatch = stepPattern.exec(rawLine);
    if (stepMatch) {
      const stepText = stepMatch[2]!.trim();
      if (stepText) {
        seenBodyStart = true;
        currentSection ??= { noteLines: [], steps: [] };
        const checked = stepMatch[1]!.toLowerCase() === 'x';
        totalSteps += 1;
        if (checked) completedSteps += 1;
        currentSection.steps.push({
          line: idx + 1,
          checked,
          text: stepText,
        });
        continue;
      }
    }

    if (currentSection) {
      currentSection.noteLines.push(rawLine);
    } else if (rawLine.trim() || summaryLines.length > 0) {
      if (title === undefined && rawLine.trim()) {
        seenBodyStart = true;
      }
      summaryLines.push(rawLine);
    }
  }

  flushSection();

  const summary = summaryLines.join('\n').trim() || undefined;
  return {
    title: title || 'Plan',
    ...(summary ? { summary } : {}),
    sections,
    totalSteps,
    completedSteps,
  };
}

/** Returns normalized step keys that changed from unchecked (`[ ]`) to checked (`[x]`) in a proposed plan update. */
export function findNewlyCheckedPlanSteps(original: string | undefined, proposed: string | undefined): Set<string> {
  if (!proposed) return new Set();
  const uncheckedBefore = new Set<string>();
  if (original) {
    for (const sec of parsePlanDocument(original).sections) {
      for (const step of sec.steps) {
        if (!step.checked) uncheckedBefore.add(normalizePlanStepKey(step.text));
      }
    }
  }
  const newlyChecked = new Set<string>();
  for (const sec of parsePlanDocument(proposed).sections) {
    for (const step of sec.steps) {
      if (!step.checked) continue;
      const key = normalizePlanStepKey(step.text);
      if (!original || uncheckedBefore.has(key)) newlyChecked.add(key);
    }
  }
  return newlyChecked;
}
