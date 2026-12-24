# Template and TypeScript cleanup

Scope the cleanup to existing lint findings in src/app and src/testing.
Remove unused imports, associate visible labels with controls and fix case scoping.
Keep the existing lint rules. Review each changed
template, then run ng lint, the headless test suite and production compilation.
Revert the cleanup commit for rollback.

For internal DOM event name collisions, update all template consumers and specs
together. Preserve the date picker's public value input. Use native buttons
for dismissal and sorting, and verify nested controls do not activate their parent.
