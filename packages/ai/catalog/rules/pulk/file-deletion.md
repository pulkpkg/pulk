# File deletion

Prefer `strictDelete` and `strictDeleteSync`. Use `safeDelete` and `safeDeleteSync` when the strict helper does not fit the operation. Reserve `forceDelete` and `forceDeleteSync` for an explained exception with a narrow `pulk/no-force-delete` lint suppression.

Follow the [file deletion rules](../../../../template/base/universal/docs/pulk/agents.md/file-deletion.md). Use asynchronous cleanup in asynchronous code and synchronous cleanup in synchronous code.
