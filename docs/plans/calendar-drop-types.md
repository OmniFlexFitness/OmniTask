# Calendar profile and nested task types

Merge live into PR 211. Retain the current agent guide. Use the optional UserProfile
fields in GoogleCalendarSyncService and SettingsGoogleCalendarSyncComponent.
Match TaskListViewComponent's drop data to Task[] and normalize timestamp reads.
Check the calendar and nesting specs, full headless suite, lint and production build.
Revert the PR to roll back. There is no data migration.

Check bundle size after using AngularFire's own field transforms in AuthService.
Use the same Firestore implementation for field transforms and writes.
