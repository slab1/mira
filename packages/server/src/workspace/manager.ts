/**
 * Workspace Manager
 * Manages workspace registry, lifecycle transitions, persistence, and crash recovery.
 */

import * as fs from 'fs';
import * as path from 'path';
import { WorkspaceContext, WorkspaceAllocationOptions, WorkspaceLifecycleStatus } from './context';
import { WorkspaceAllocator } from './allocator';

export class WorkspaceManager {
  private registryFile: string;
  private workspaces: Map<string, WorkspaceContext> = new Map();
  private allocator: WorkspaceAllocator;

  constructor(registryDir: string = path.join(process.cwd(), '.mira')) {
    this.registryFile = path.join(registryDir, 'workspaces-registry.json');
    this.allocator = new WorkspaceAllocator(path.join(registryDir, 'workspaces'));
    this.loadRegistry();
  }

  private loadRegistry(): void {
    try {
      if (fs.existsSync(this.registryFile)) {
        const raw = fs.readFileSync(this.registryFile, 'utf-8');
        const list: WorkspaceContext[] = JSON.parse(raw);
        for (const ws of list) {
          this.workspaces.set(ws.workspaceId, ws);
        }
      }
    } catch (err: any) {
      console.error('Failed to load workspace registry:', err.message);
    }
  }

  private saveRegistry(): void {
    try {
      const dir = path.dirname(this.registryFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const list = Array.from(this.workspaces.values());
      fs.writeFileSync(this.registryFile, JSON.stringify(list, null, 2), 'utf-8');
    } catch (err: any) {
      console.error('Failed to save workspace registry:', err.message);
    }
  }

  public createWorkspace(options: WorkspaceAllocationOptions): WorkspaceContext {
    const context = this.allocator.allocate(options);
    context.status = 'active';
    this.workspaces.set(context.workspaceId, context);
    this.saveRegistry();
    return context;
  }

  public getWorkspace(workspaceId: string): WorkspaceContext | undefined {
    return this.workspaces.get(workspaceId);
  }

  public listWorkspaces(): WorkspaceContext[] {
    return Array.from(this.workspaces.values());
  }

  public updateStatus(workspaceId: string, status: WorkspaceLifecycleStatus): WorkspaceContext {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }
    ws.status = status;
    ws.updatedAt = Date.now();
    this.workspaces.set(workspaceId, ws);
    this.saveRegistry();
    return ws;
  }

  public removeWorkspace(workspaceId: string): boolean {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) return false;

    this.allocator.dispose(ws);
    this.workspaces.delete(workspaceId);
    this.saveRegistry();
    return true;
  }

  public recoverOrphanedWorkspaces(): number {
    let recoveredCount = 0;
    for (const ws of this.workspaces.values()) {
      if (!fs.existsSync(ws.workingDirectory)) {
        ws.status = 'failed';
        ws.updatedAt = Date.now();
        recoveredCount++;
      }
    }
    this.saveRegistry();
    return recoveredCount;
  }
}

export const defaultWorkspaceManager = new WorkspaceManager();
