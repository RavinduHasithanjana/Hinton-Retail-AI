import { create } from 'zustand';

interface UiState {
  theme: 'light' | 'dark';
  sidebarCollapsed: boolean;
  toggleTheme: () => void;
  setTheme: (theme: 'light' | 'dark') => void;
  toggleSidebar: () => void;
}

const THEME_KEY = 'hinton.theme';
const SIDEBAR_KEY = 'hinton.sidebar-collapsed';

function readTheme(): 'light' | 'dark' {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  localStorage.setItem(THEME_KEY, theme);
}

export const useUiStore = create<UiState>((set, get) => ({
  theme: readTheme(), // restore the persisted (or system) theme at startup
  sidebarCollapsed: localStorage.getItem(SIDEBAR_KEY) === '1',
  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
  },
  toggleTheme: () => {
    const next = get().theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    set({ theme: next });
  },
  toggleSidebar: () => {
    const next = !get().sidebarCollapsed;
    localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0');
    set({ sidebarCollapsed: next });
  },
}));

// Apply the persisted theme once at module load.
applyTheme(useUiStore.getState().theme);
