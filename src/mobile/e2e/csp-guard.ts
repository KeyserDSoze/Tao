import { expect, test as base, type BrowserContext } from '@playwright/test';

export type CspViolation = { source: 'event' | 'console'; directive: string; blocked: string };

/**
 * Collects every Content-Security-Policy violation of the pages of a context: the `securitypolicyviolation`
 * event (which names the directive and what was blocked) and the browser's own «Refused to ...» console report.
 */
export async function watchCsp(context: BrowserContext): Promise<CspViolation[]> {
  const violations: CspViolation[] = [];
  await context.exposeFunction('taoCspViolation', (violation: CspViolation) => { violations.push(violation); });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', event => {
      const report = (window as unknown as { taoCspViolation?: (v: CspViolation) => void }).taoCspViolation;
      report?.({ source: 'event', directive: event.violatedDirective, blocked: event.blockedURI });
    });
  });
  context.on('console', message => {
    if (/Content Security Policy|Refused to /.test(message.text()))
      violations.push({ source: 'console', directive: '', blocked: message.text().slice(0, 200) });
  });
  return violations;
}

/** `test` that fails when the page it drives breaks its own Content-Security-Policy, whatever the test checks. */
export const test = base.extend({
  context: async ({ context }, use) => {
    const violations = await watchCsp(context);
    await use(context);
    expect(violations, 'Content-Security-Policy violations').toEqual([]);
  }
});

export { expect };
