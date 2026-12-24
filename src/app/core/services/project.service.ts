import { Injectable, inject, signal, Injector, runInInjectionContext } from '@angular/core';
import {
  Firestore,
  collection,
  addDoc,
  doc,
  updateDoc,
  deleteDoc,
  getDoc,
  getDocs,
  query,
  where,
  collectionData,
  deleteField,
  DocumentReference,
  writeBatch,
} from '@angular/fire/firestore';
import {
  Project,
  Section,
  DEFAULT_SECTIONS,
  PointScaleConfig,
  Tag,
} from '../models/domain.model';
import { migrateValue } from '../utils/point-scale.utils';
import { AuthService } from '../auth/auth.service';
import { Observable, switchMap, of, map, firstValueFrom } from 'rxjs';
import { GoogleTasksSyncService } from './google-tasks-sync.service';
import { PermissionsService } from './permissions.service';

@Injectable({
  providedIn: 'root',
})
export class ProjectService {
  private firestore = inject(Firestore);
  private auth = inject(AuthService);
  private googleTasksSyncService = inject(GoogleTasksSyncService);
  private permissions = inject(PermissionsService);
  private injector = inject(Injector);

  private projectsCollection = collection(this.firestore, 'projects');

  // Loading state for UI feedback
  loading = signal(false);
  error = signal<string | null>(null);

  // Currently selected project
  selectedProjectId = signal<string | null>(null);

  /**
   * Get all projects globally (for Admin view)
   */
  getAllProjects(): Observable<Project[]> {
    const q = query(this.projectsCollection);
    return runInInjectionContext(this.injector, () => {
      return collectionData(q, { idField: 'id' }) as Observable<Project[]>;
    });
  }

  /**
   * Marker name used for each user's auto-generated "Personal" project.
   * Standalone tasks created from the My Tasks dashboard live here.
   */
  static readonly PERSONAL_PROJECT_NAME = 'Personal';

  /**
   * Get all archived projects the current user was a part of.
   * Used by the My Tasks dashboard's "Projects completed / previously on" panel.
   */
  getMyArchivedProjects(): Observable<Project[]> {
    return this.getMyProjects().pipe(
      map((projects) => projects.filter((p) => p.status === 'archived')),
    );
  }

  /**
   * Get the user's personal, catch-all project for standalone tasks.
   * Creates it lazily the first time a user visits My Tasks. The project is
   * single-member (the user themself) and is intentionally hidden from the
   * main projects list when rendering the user's project roster.
   */
  async getOrCreatePersonalProject(): Promise<Project> {
    const user = this.auth.currentUserSig();
    if (!user) throw new Error('Not authenticated');
    const existing = await firstValueFrom(this.getMyProjects());
    const personal = existing.find(
      (p) => p.ownerId === user.uid && p.name === ProjectService.PERSONAL_PROJECT_NAME,
    );
    if (personal) return personal;

    // Bypass permission checks — every user needs a personal project.
    const sections: Section[] = DEFAULT_SECTIONS.map((s) => ({
      ...s,
      id: crypto.randomUUID(),
    }));
    const project: Omit<Project, 'id'> = {
      name: ProjectService.PERSONAL_PROJECT_NAME,
      description: 'Your personal tasks — standalone work that is not part of a project.',
      color: '#00d2ff',
      ownerId: user.uid,
      memberIds: [user.uid],
      sections,
      createdAt: new Date(),
      updatedAt: new Date(),
      status: 'active',
    };
    const ref = await addDoc(this.projectsCollection, project);
    return { id: ref.id, ...project } as Project;
  }

  /**
   * Get all projects for the current user
   */
  getMyProjects(): Observable<Project[]> {
    return this.auth.user$.pipe(
      switchMap((user) => {
        if (!user) return of([]);
        // Query projects where user is owner or member
        const q = query(this.projectsCollection, where('memberIds', 'array-contains', user.uid));
        return runInInjectionContext(this.injector, () => {
          return collectionData(q, { idField: 'id' }) as Observable<Project[]>;
        });
      }),
      map((projects) => projects.sort((a, b) => a.name.localeCompare(b.name))),
    );
  }
  /**
   * Get all unique tags from all user's projects
   */
  getAllTags(): Observable<Tag[]> {
    return this.getMyProjects().pipe(
      map((projects) => {
        const tags = projects.flatMap((p) => p.tags || []);
        // Deduplicate by ID
        const uniqueTags = new Map<string, Tag>();
        tags.forEach((t) => uniqueTags.set(t.id, t));
        return Array.from(uniqueTags.values()).sort((a, b) => a.name.localeCompare(b.name));
      }),
    );
  }

  /**
   * Get a single project by ID
   */
  async getProject(id: string): Promise<Project | null> {
    try {
      const docRef = doc(this.firestore, `projects/${id}`);
      const snap = await getDoc(docRef);
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() } as Project;
    } catch (err) {
      console.error('Failed to fetch project:', err);
      return null;
    }
  }

  /**
   * Get project as observable (for real-time updates)
   */
  getProject$(id: string): Observable<Project | null> {
    return runInInjectionContext(this.injector, () => {
      return collectionData(
        query(collection(this.firestore, 'projects'), where('__name__', '==', id)),
        { idField: 'id' },
      ).pipe(map((docs) => (docs[0] as Project) || null));
    });
  }

  /**
   * Create a new project with default sections
   */
  async createProject(
    name: string,
    description: string = '',
    color: string = '#6366f1',
  ): Promise<DocumentReference> {
    this.loading.set(true);
    this.error.set(null);

    try {
      const user = this.auth.currentUserSig();
      if (!user) throw new Error('Not authenticated');
      this.permissions.requirePermission('canCreateProjects');

      // Create default sections with unique IDs
      const sections: Section[] = DEFAULT_SECTIONS.map((s) => ({
        ...s,
        id: crypto.randomUUID(),
      }));

      const project: Omit<Project, 'id'> = {
        name,
        description,
        color,
        ownerId: user.uid,
        memberIds: [user.uid],
        sections,
        createdAt: new Date(),
        updatedAt: new Date(),
        status: 'active',
      };

      const result = await addDoc(this.projectsCollection, project);

      // Also create a corresponding task list in Google Tasks
      await this.googleTasksSyncService.createTaskListForProject(result.id, name);

      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create project';
      this.error.set(message);
      throw err;
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Update a project
   */
  async updateProject(
    id: string,
    data: Partial<Omit<Project, 'syncStatus' | 'googleTaskListId'>> & {
      syncStatus?: Project['syncStatus'] | null;
      googleTaskListId?: string | null;
    },
  ): Promise<void> {
    this.loading.set(true);
    this.error.set(null);

    try {
      const docRef = doc(this.firestore, `projects/${id}`);
      await updateDoc(docRef, { ...data, updatedAt: new Date() });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update project';
      this.error.set(message);
      throw err;
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Remove the icon from a project by clearing the Firestore field entirely.
   * Uses deleteField() so the document shape matches "no icon was ever set",
   * instead of leaving a sentinel null in the stored document.
   */
  async clearProjectIcon(id: string): Promise<void> {
    const docRef = doc(this.firestore, `projects/${id}`);
    await updateDoc(docRef, { icon: deleteField(), updatedAt: new Date() });
  }

  /**
   * Delete a project (and optionally its tasks)
   */
  async deleteProject(id: string): Promise<void> {
    this.loading.set(true);
    this.error.set(null);

    try {
      this.permissions.requirePermission('canDeleteProjects');
      const project = await this.getProject(id);
      if (!project) throw new Error('Project not found');

      // First delete the corresponding Google Tasks list (if any)
      if (project.googleTaskListId) {
        await this.googleTasksSyncService.deleteTaskListForProject(project.googleTaskListId);
      }

      // Then delete the project from Firestore
      const docRef = doc(this.firestore, `projects/${id}`);
      await deleteDoc(docRef);

      // Note: Tasks should be deleted separately or via Cloud Function
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete project';
      this.error.set(message);
      throw err;
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Archive a project
   */
  async archiveProject(id: string): Promise<void> {
    return this.updateProject(id, { status: 'archived' });
  }

  /**
   * Restore an archived project
   */
  async restoreProject(id: string): Promise<void> {
    return this.updateProject(id, { status: 'active' });
  }

  /**
   * Add a section to a project
   */
  async addSection(projectId: string, name: string, color?: string): Promise<Section> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const newSection: Section = {
      id: crypto.randomUUID(),
      name,
      order: project.sections.length,
      color,
    };

    const updatedSections = [...project.sections, newSection];
    await this.updateProject(projectId, { sections: updatedSections });

    return newSection;
  }

  /**
   * Update a section
   */
  async updateSection(projectId: string, sectionId: string, data: Partial<Section>): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const updatedSections = project.sections.map((s) =>
      s.id === sectionId ? { ...s, ...data } : s,
    );

    await this.updateProject(projectId, { sections: updatedSections });
  }

  /**
   * Remove a section from a project
   */
  async removeSection(projectId: string, sectionId: string): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const updatedSections = project.sections
      .filter((s) => s.id !== sectionId)
      .map((s, i) => ({ ...s, order: i })); // Re-index orders

    await this.updateProject(projectId, { sections: updatedSections });
  }

  /**
   * Reorder sections
   */
  async reorderSections(projectId: string, sections: Section[]): Promise<void> {
    await this.updateProject(projectId, { sections });
  }

  /**
   * Add a member to a project
   */
  async addMember(projectId: string, userId: string): Promise<void> {
    this.permissions.requirePermission('canInviteMembers');
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    if (!project.memberIds?.includes(userId)) {
      const updatedMemberIds = [...(project.memberIds || []), userId];
      await this.updateProject(projectId, { memberIds: updatedMemberIds });
    }
  }

  /**
   * Remove a member from a project. If the member also held a project-admin
   * grant, that grant is revoked in the same write so we never leave a
   * dangling admin id pointing at a non-member.
   */
  async removeMember(projectId: string, userId: string): Promise<void> {
    this.permissions.requirePermission('canInviteMembers');
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    // Prevent removing the owner
    if (project.ownerId === userId) {
      throw new Error('Cannot remove project owner');
    }

    const updatedMemberIds = (project.memberIds || []).filter((id) => id !== userId);
    const patch: Partial<Project> = { memberIds: updatedMemberIds };

    // Only touch adminIds when the removed member actually had the grant —
    // changing adminIds is owner-restricted by the rules, so we avoid an
    // unnecessary (and potentially denied) write for a plain member.
    if ((project.adminIds || []).includes(userId)) {
      patch.adminIds = (project.adminIds || []).filter((id) => id !== userId);
    }

    await this.updateProject(projectId, patch);
  }

  /**
   * Grant or revoke project-admin rights for a member. Only the project owner
   * (or a global admin/super-admin) may do this; the Firestore rules enforce
   * the owner restriction server-side. An admin must already be a project
   * member, and the owner can't be listed as an admin (they outrank one).
   */
  async setProjectAdmin(projectId: string, userId: string, makeAdmin: boolean): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    if (userId === project.ownerId) {
      throw new Error('The project owner already has full admin rights.');
    }

    const admins = new Set(project.adminIds || []);
    if (makeAdmin) {
      if (!(project.memberIds || []).includes(userId)) {
        throw new Error('Add this person to the project before making them an admin.');
      }
      if (admins.has(userId)) return; // Already an admin — no-op.
      admins.add(userId);
    } else {
      if (!admins.has(userId)) return; // Not an admin — no-op.
      admins.delete(userId);
    }

    await this.updateProject(projectId, { adminIds: Array.from(admins) });
  }

  /**
   * Transfer ownership of a project to another current member. The previous
   * owner stays on as a project admin so they keep elevated access; the new
   * owner is removed from the admin list (they now sit above it). Only the
   * current owner (or a global admin/super-admin) may transfer; the rules
   * enforce this server-side.
   */
  async transferOwnership(projectId: string, newOwnerId: string): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const currentUser = this.auth.currentUserSig();
    if (!currentUser) throw new Error('Not authenticated');

    const isGlobalAdmin = this.permissions.currentPermissions().isSuperAdmin;
    if (project.ownerId !== currentUser.uid && !isGlobalAdmin) {
      throw new Error('Only the project owner can transfer ownership.');
    }
    if (newOwnerId === project.ownerId) {
      throw new Error('This person already owns the project.');
    }
    if (!(project.memberIds || []).includes(newOwnerId)) {
      throw new Error('You can only transfer ownership to a current project member.');
    }

    const previousOwnerId = project.ownerId;
    const admins = new Set(project.adminIds || []);
    admins.delete(newOwnerId); // New owner outranks the admin list.
    admins.add(previousOwnerId); // Previous owner keeps elevated access.

    await this.updateProject(projectId, {
      ownerId: newOwnerId,
      adminIds: Array.from(admins),
    });
  }

  /**
   * Links a global custom field to a project
   */
  async linkCustomField(projectId: string, fieldId: string): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const currentIds = project.customFieldIds || [];
    if (currentIds.includes(fieldId)) return; // Already linked

    await this.updateProject(projectId, {
      customFieldIds: [...currentIds, fieldId],
    });
  }

  /**
   * Unlinks a global custom field from a project
   */
  async unlinkCustomField(projectId: string, fieldId: string): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const updatedIds = (project.customFieldIds || []).filter((id) => id !== fieldId);
    await this.updateProject(projectId, { customFieldIds: updatedIds });
  }

  /**
   * Add a tag to a project
   */
  async addTag(projectId: string, tag: Omit<Tag, 'id'>): Promise<Tag> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    // Validate tag name
    const trimmedName = tag.name.trim();
    if (!trimmedName) throw new Error('Tag name cannot be empty');

    // Check if tag with name already exists
    const existing = project.tags?.find((t) => t.name.toLowerCase() === trimmedName.toLowerCase());
    if (existing) return existing;

    const newTag: Tag = {
      ...tag,
      name: trimmedName,
      id: crypto.randomUUID(),
    };

    const updatedTags = [...(project.tags || []), newTag];
    await this.updateProject(projectId, { tags: updatedTags });

    return newTag;
  }

  /**
   * Update the project's point-scale configuration. If existing tasks have
   * `pointValue` set, each value is migrated through `migrateValue` so that
   * switching scale shape (e.g. linear → Fibonacci, or toggling PERT) keeps
   * the closest equivalent rather than dropping data.
   *
   * Order matters: we migrate task values FIRST and only update the project
   * config after every batch has committed. If a batch fails, the project
   * still reflects the old config so the UI and the task data stay in sync.
   */
  async updatePointScaleConfig(projectId: string, newConfig: PointScaleConfig | null): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const prevConfig = project.pointScaleConfig;

    // 1. Pre-compute every migration in memory so the project document is
    //    only updated when we know we have a complete plan. Firestore's
    //    500-op-per-batch limit means we can't make the task rewrites truly
    //    atomic, but committing all batches up-front and rolling back
    //    committed slices on failure keeps the project + task state aligned.
    const tasksQuery = query(
      collection(this.firestore, 'tasks'),
      where('projectId', '==', projectId),
    );
    const snapshot = await getDocs(tasksQuery);
    const plan = snapshot.docs
      .filter((d) => (d.data() as { pointValue?: unknown }).pointValue)
      .map((d) => {
        const data = d.data() as { pointValue?: unknown };
        const oldValue = data.pointValue as Parameters<typeof migrateValue>[0];
        const migrated = newConfig
          ? migrateValue(oldValue, prevConfig, newConfig)
          : undefined;
        return { ref: d.ref, oldValue, migrated } as const;
      });

    // Track which entries have been successfully committed so we can roll
    // them back if a later batch fails.
    const committed: typeof plan = [];

    try {
      for (let i = 0; i < plan.length; i += 400) {
        const slice = plan.slice(i, i + 400);
        const batch = writeBatch(this.firestore);
        for (const entry of slice) {
          if (entry.migrated) {
            batch.update(entry.ref, { pointValue: entry.migrated, updatedAt: new Date() });
          } else {
            batch.update(entry.ref, { pointValue: deleteField(), updatedAt: new Date() });
          }
        }
        await batch.commit();
        committed.push(...slice);
      }
    } catch (err) {
      // Best-effort rollback: restore the original pointValue on every task
      // that we already overwrote. Each rollback batch is committed even if
      // later ones fail, so the project document is never flipped when the
      // task data is in a mixed state.
      for (let i = 0; i < committed.length; i += 400) {
        const slice = committed.slice(i, i + 400);
        const batch = writeBatch(this.firestore);
        for (const entry of slice) {
          batch.update(entry.ref, { pointValue: entry.oldValue, updatedAt: new Date() });
        }
        try {
          await batch.commit();
        } catch (rollbackErr) {
          console.error('Rollback failed for batch starting at', i, rollbackErr);
        }
      }
      throw err;
    }

    // 2. Every task is on the new shape — flip the project config last.
    if (newConfig === null) {
      const docRef = doc(this.firestore, `projects/${projectId}`);
      await updateDoc(docRef, {
        pointScaleConfig: deleteField(),
        updatedAt: new Date(),
      });
    } else {
      await this.updateProject(projectId, { pointScaleConfig: newConfig });
    }
  }

  /**
   * Remove a tag from a project
   */
  async removeTag(projectId: string, tagId: string): Promise<void> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const updatedTags = (project.tags || []).filter((t) => t.id !== tagId);
    await this.updateProject(projectId, { tags: updatedTags });
  }
}
