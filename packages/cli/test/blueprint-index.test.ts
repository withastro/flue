import { describe, expect, it } from 'vitest';
import { parseBlueprintFrontmatter, validateBlueprintBody } from '../src/lib/blueprint-index.ts';

describe('parseBlueprintFrontmatter()', () => {
	it('accepts CRLF line endings from an autocrlf Windows checkout', () => {
		const named = parseBlueprintFrontmatter(
			'---\r\n{"kind":"channel","version":2,"website":"https://example.com"}\r\n---\r\nBody',
			'channel--example.md',
		);

		expect(named.version).toBe(2);
	});
});

describe('validateBlueprintBody()', () => {
	it('rejects non-contiguous entries or histories that do not match frontmatter version', () => {
		const skipped = `## Upgrade Guide

### Version 1 — 2026-06-13

Initial version.

### Version 3 — 2026-06-14

\`\`\`diff
--- a/file.ts
+++ b/file.ts
\`\`\`
`;
		const short = '## Upgrade Guide\n\n### Version 1 — 2026-06-14\n\nInitial version.\n';

		expect(() => validateBlueprintBody(skipped, 'channel--example.md', 2)).toThrow(
			'expected Version 2',
		);
		expect(() => validateBlueprintBody(short, 'channel--example.md', 2)).toThrow(
			'exactly 2 version entries',
		);
	});
});
