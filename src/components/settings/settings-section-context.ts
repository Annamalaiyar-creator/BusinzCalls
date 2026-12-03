'use client';

import { createContext } from 'react';

import type { SettingsSection } from './settings-sections';

/** The open section, so panel heads can show its icon. */
export const SettingsSectionContext = createContext<SettingsSection | null>(
  null
);
