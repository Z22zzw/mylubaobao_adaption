export interface AppPreferences {
  theme: 'light' | 'dark';
  inspectorWidth: number;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
}

export const paneWidths = {
  inspector: { min: 292, max: 480, default: 316 },
  sidebar: { min: 72, max: 240, default: 196, collapsed: 72 },
} as const;

export const defaultPreferences: Readonly<AppPreferences> = {
  theme: 'light',
  inspectorWidth: paneWidths.inspector.default,
  sidebarWidth: paneWidths.sidebar.default,
  sidebarCollapsed: false,
};

export interface LocalBackupDownload {
  downloadUrl: string;
  fileName: string;
  expiresAt: number;
}
