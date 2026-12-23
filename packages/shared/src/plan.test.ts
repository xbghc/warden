import { describe, expect, it } from 'vitest';
import {
  extractPlanStepTitle,
  findNewlyCheckedPlanSteps,
  formatPlanLabel,
  formatPlanStepPrompt,
  isPlanPath,
  parsePlanDocument,
  WARDEN_PLAN_PATH,
} from './plan.js';
import { deriveTaskTitle } from './todo.js';

describe('plan document parser and helpers', () => {
  it('identifies the virtual plan path and formats branch labels', () => {
    expect(isPlanPath(WARDEN_PLAN_PATH)).toBe(true);
    expect(isPlanPath('plan.md')).toBe(false);
    expect(isPlanPath('src/warden:plan.md')).toBe(false);
    expect(formatPlanLabel('main')).toBe('Plan (main)');
    expect(formatPlanLabel(null)).toBe('Plan');
  });

  it('parses headings, summary prose, sections and checklist items while ignoring fenced code blocks', () => {
    const markdown = [
      '# OAuth Token Refresh',
      '',
      'Coordinate short-lived access tokens without breaking active sessions.',
      '',
      '```md',
      '# Ignored heading inside fence',
      '- [ ] Ignored step inside backtick fence',
      '```',
      '',
      '## Token Lifecycle',
      'Keep clock skew under 30 seconds.',
      '- [x] Extract `parseExpiry` helper in `src/auth/token.ts`',
      '- [ ] Add refresh retry guard on `401` responses',
      '',
      '~~~markdown',
      '## Ignored tilde section',
      '- [X] Ignored step inside tilde fence',
      '~~~',
      '',
      '### Verification',
      '1. [ ] Add regression tests for concurrent refresh calls',
    ].join('\r\n');

    const parsed = parsePlanDocument(markdown);
    expect(parsed.title).toBe('OAuth Token Refresh');
    expect(parsed.summary).toContain('Coordinate short-lived access tokens');
    expect(parsed.summary).toContain('- [ ] Ignored step inside backtick fence');
    expect(parsed.totalSteps).toBe(3);
    expect(parsed.completedSteps).toBe(1);
    expect(parsed.sections).toEqual([
      {
        heading: 'Token Lifecycle',
        notes: ['Keep clock skew under 30 seconds.', '', '~~~markdown', '## Ignored tilde section', '- [X] Ignored step inside tilde fence', '~~~'].join('\n'),
        steps: [
          { line: 12, checked: true, text: 'Extract `parseExpiry` helper in `src/auth/token.ts`' },
          { line: 13, checked: false, text: 'Add refresh retry guard on `401` responses' },
        ],
      },
      {
        heading: 'Verification',
        steps: [{ line: 21, checked: false, text: 'Add regression tests for concurrent refresh calls' }],
      },
    ]);
  });

  it('defaults title to Plan when no H1 precedes the checklist', () => {
    const parsed = parsePlanDocument('- [ ] First step\n* [X] Second step\n');
    expect(parsed).toEqual({
      title: 'Plan',
      sections: [
        {
          steps: [
            { line: 1, checked: false, text: 'First step' },
            { line: 2, checked: true, text: 'Second step' },
          ],
        },
      ],
      totalSteps: 2,
      completedSteps: 1,
    });
  });

  it('formats planned step prompts and derives clean task titles', () => {
    const prompt = formatPlanStepPrompt('Extract `parseExpiry` helper in `src/auth/token.ts`');
    expect(prompt).toBe(
      'Implement this planned step and mark it complete ([x]) in warden:plan.md:\n\n- [ ] Extract `parseExpiry` helper in `src/auth/token.ts`',
    );
    expect(extractPlanStepTitle(prompt)).toBe('Extract parseExpiry helper in src/auth/token.ts');
    expect(deriveTaskTitle(prompt)).toBe('Extract parseExpiry helper in src/auth/token.ts');
  });

  it('finds steps newly marked complete between original and proposed plan revisions', () => {
    const original = ['# Release Plan', '- [x] Already done', '- [ ] Wire plan store', '- [ ] Add VS Code flip toggle'].join('\n');
    const proposed = ['# Release Plan', '- [x] Already done', '- [x]   Wire   plan store  ', '- [ ] Add VS Code flip toggle'].join('\n');

    expect([...findNewlyCheckedPlanSteps(original, proposed)]).toEqual(['Wire plan store']);
    expect([...findNewlyCheckedPlanSteps(undefined, proposed)]).toEqual(['Already done', 'Wire plan store']);
    expect([...findNewlyCheckedPlanSteps(original, undefined)]).toEqual([]);
  });
});
