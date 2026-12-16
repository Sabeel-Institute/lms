/**
 * What React reports about a screen itself: two rows with one key, state set
 * while drawing another component, hooks out of order. Each is a fault in the
 * screen however right it looks, and shows later as a row drawn twice or a
 * form kept from the last person it was about. Only a development build says
 * so, which is what the browser suites run on.
 */
const FAULT =
  /two children with the same key|unique "key" prop|Cannot update a component|Maximum update depth|change in the order of Hooks|Rendered (more|fewer) hooks/;

/** Calls `report` with each fault once, and the address it was on. */
export function onReactFault(page, report) {
  const seen = new Set();
  page.on('console', (m) => {
    const said = m.text();
    const kind = FAULT.exec(said)?.[0];
    if (m.type() !== 'error' || !kind) return;
    const { pathname } = new URL(page.url());
    const fault = `${kind} on ${pathname}: ${said.slice(-60)}`;
    if (seen.has(fault)) return;
    seen.add(fault);
    report(fault);
  });
}
