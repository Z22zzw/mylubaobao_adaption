export interface AppPreferences {
  theme: 'light' | 'dark';
  inspectorWidth: number;
}

export const paneWidths = {
  inspector: { min: 292, max: 480, default: 316 },
} as const;

export const defaultPreferences: Readonly<AppPreferences> = {
  theme: 'light',
  inspectorWidth: paneWidths.inspector.default,
};

export interface LocalBackupDownload {
  downloadUrl: string;
  fileName: string;
  expiresAt: number;
}
