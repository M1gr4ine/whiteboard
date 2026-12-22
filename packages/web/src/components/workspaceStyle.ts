import { createContext } from 'react';
import { safeStorage } from '../api/safeStorage';

export type WorkspaceStyle = 'm3' | 'dialogue';
export const WorkspaceStyleContext = createContext<WorkspaceStyle>('m3');

const storageKey = 'whiteboard.workspaceStyle';

export function readWorkspaceStyle(): WorkspaceStyle {
  return safeStorage.getItem(storageKey) === 'dialogue' ? 'dialogue' : 'm3';
}

export function saveWorkspaceStyle(style: WorkspaceStyle) {
  safeStorage.setItem(storageKey, style);
}
