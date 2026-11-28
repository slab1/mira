/**
 * Workspace Context Model
 * Defines explicit project, repository, checkout, branch, commit, session,
 * agent, candidate workspace, and mission relationships for Mira agent workspaces.
 */

export type WorkspaceIsolationMode = 'worktree' | 'copy' | 'shared-readonly' | 'sandbox';

export type WorkspaceLifecycleStatus =
  | 'requested'
  | 'allocated'
  | 'active'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'under_review'
  | 'approved'
  | 'rejected'
  | 'promoted'
  | 'archived';

export interface WorkspaceContext {
  workspaceId: string;
  projectId: string;
  projectName: string;
  repositoryPath: string;
  workingDirectory: string;
  branch: string;
  commitHash: string;
  sessionId?: string;
  agentId?: string;
  missionId?: string;
  isolationMode: WorkspaceIsolationMode;
  status: WorkspaceLifecycleStatus;
  createdAt: number;
  updatedAt: number;
  ownerId?: string;
  metadata?: Record<string, any>;
}

export interface WorkspaceAllocationOptions {
  projectId: string;
  projectName: string;
  repositoryPath: string;
  branch?: string;
  commitHash?: string;
  sessionId?: string;
  agentId?: string;
  missionId?: string;
  isolationMode?: WorkspaceIsolationMode;
  ownerId?: string;
  metadata?: Record<string, any>;
}
