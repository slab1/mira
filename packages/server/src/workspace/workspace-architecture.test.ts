import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { WorkspaceManager } from './manager';

describe('Workspace Architecture & Isolation', () => {
  const testDir = path.join(process.cwd(), '.mira-test-workspaces');
  let manager: WorkspaceManager;

  beforeEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    fs.mkdirSync(testDir, { recursive: true });
    manager = new WorkspaceManager(testDir);
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should create and register an isolated workspace', () => {
    const projectPath = process.cwd();
    const ws = manager.createWorkspace({
      projectId: 'proj_123',
      projectName: 'Test Project',
      repositoryPath: projectPath,
      isolationMode: 'copy',
    });

    expect(ws.workspaceId).toBeDefined();
    expect(ws.status).toBe('active');
    expect(fs.existsSync(ws.workingDirectory)).toBe(true);

    const fetched = manager.getWorkspace(ws.workspaceId);
    expect(fetched).toBeDefined();
    expect(fetched?.workspaceId).toBe(ws.workspaceId);

    manager.removeWorkspace(ws.workspaceId);
    expect(manager.getWorkspace(ws.workspaceId)).toBeUndefined();
  });

  it('should track workspace lifecycle status transitions', () => {
    const projectPath = process.cwd();
    const ws = manager.createWorkspace({
      projectId: 'proj_456',
      projectName: 'Test Project 2',
      repositoryPath: projectPath,
      isolationMode: 'copy',
    });

    manager.updateStatus(ws.workspaceId, 'under_review');
    let updated = manager.getWorkspace(ws.workspaceId);
    expect(updated?.status).toBe('under_review');

    manager.updateStatus(ws.workspaceId, 'approved');
    updated = manager.getWorkspace(ws.workspaceId);
    expect(updated?.status).toBe('approved');

    manager.removeWorkspace(ws.workspaceId);
  });
});
