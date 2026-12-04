import { describe, expect, it } from 'vitest';
import { resolveDockWorkspaceId } from './dock-workspace';

describe('resolveDockWorkspaceId', () => {
  it('uses the Chat session workspace on the full-page Chat route', () => {
    expect(resolveDockWorkspaceId('chat', 'canvas-workspace', 'chat-workspace'))
      .toBe('chat-workspace');
  });

  it('uses an independent Global session regardless of the Canvas workspace', () => {
    expect(resolveDockWorkspaceId('chat', 'canvas-workspace', null)).toBe('__global_chat__');
    expect(resolveDockWorkspaceId('chat', 'other-canvas', null)).toBe('__global_chat__');
  });

  it('ignores retained Chat scope on workspace-bound views', () => {
    expect(resolveDockWorkspaceId('canvas', 'canvas-workspace', 'chat-workspace'))
      .toBe('canvas-workspace');
    expect(resolveDockWorkspaceId('nodes', 'canvas-workspace', 'chat-workspace'))
      .toBe('canvas-workspace');
    expect(resolveDockWorkspaceId('graph', 'canvas-workspace', 'chat-workspace'))
      .toBe('canvas-workspace');
  });

  it('uses the global local dock scope on plugin and global routes instead of inheriting a VPS workspace', () => {
    expect(resolveDockWorkspaceId('plugin:focus-reader', 'vps-workspace', 'chat-workspace'))
      .toBe('__global_chat__');
    expect(resolveDockWorkspaceId('plugins', 'vps-workspace', null)).toBe('__global_chat__');
    expect(resolveDockWorkspaceId('scheduled', 'vps-workspace', null)).toBe('__global_chat__');
  });
});
