// The fake page the harness installed, for tests that need to look at <html> or the focused element.
import './web-harness.ts';
export const page = (globalThis as any).document;
