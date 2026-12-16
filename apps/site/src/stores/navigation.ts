import { writable, derived } from 'svelte/store';
import type { Writable } from 'svelte/store';
import {
  GRAPH_EDITOR_WORKSPACE,
  graphEditorLocation,
  isGraphEditorLocation,
} from '../lib/client/flow-editor/graph-editor-location';

export const navigationItems = [
  { id: 'chat', label: 'Chat', icon: '💬', description: 'Conversation interface' },
  { id: 'dashboard', label: 'Dashboard', icon: '📊', description: 'System overview' },
  { id: 'projects', label: 'Projects', icon: '📁', description: 'Task graph & projects' },
  { id: 'agency', label: 'Agency', icon: '🎯', description: 'Desires and Active Operator' },
  { id: 'persona', label: 'Persona', icon: '👤', description: 'Identity & personality' },
  { id: 'voice', label: 'Voice', icon: '🎤', description: 'Speech settings' },
  { id: 'training', label: 'AI Training', icon: '🧠', description: 'LoRA adapters' },
  { id: 'terminal', label: 'Terminal', icon: '⌨', description: 'Codex terminal conversation' },
  { id: 'system', label: 'System', icon: '⚙️', description: 'Settings & tools' },
];

// Views that shouldn't be restored (trigger expensive operations on mount)
const HEAVY_VIEWS = ['training'];

function restoredView(value: string | null, defaultValue: string): string {
  return value && navigationItems.some(item => item.id === value) && !HEAVY_VIEWS.includes(value)
    ? value : defaultValue;
}

// URL hash-based navigation persistence - most reliable across dev server reloads
function createNavigationStore(defaultValue: string) {
  const globalKey = '__MH_ACTIVE_VIEW_STORE__';

  // Reuse existing store during HMR
  if (typeof window !== 'undefined' && (window as any)[globalKey]) {
    return (window as any)[globalKey];
  }

  // Priority: URL hash > localStorage > default
  const getInitialValue = (): string => {
    if (typeof window === 'undefined') return defaultValue;

    const view = new URLSearchParams(window.location.hash.slice(1)).get('view');
    if (view !== null) return restoredView(view, defaultValue);

    try {
      return restoredView(localStorage.getItem('mh_active_view'), defaultValue);
    } catch {}

    return defaultValue;
  };

  const store = writable<string>(getInitialValue());

  if (typeof window !== 'undefined') {
    let initialized = false;
    // Sync store changes to localStorage and URL hash without polluting an empty pre-login URL
    store.subscribe(value => {
      const isInitial = !initialized;
      initialized = true;
      // Persist normalized view to localStorage as backup
      try {
        localStorage.setItem('mh_active_view', value);
      } catch {}
      if (isInitial && !window.location.hash) return;
      // Update URL hash without triggering navigation or dropping history.state
      const params = new URLSearchParams(window.location.hash.slice(1));
      params.set('view', value);
      const newHash = params.toString();
      if (window.location.hash !== `#${newHash}`) {
        history.replaceState(history.state, '', `#${newHash}`);
      }
    });

    // Listen for browser back/forward navigation
    window.addEventListener('hashchange', () => {
      const view = new URLSearchParams(window.location.hash.slice(1)).get('view');
      store.set(restoredView(view, defaultValue));
    });

    // Cache store for HMR
    (window as any)[globalKey] = store;
  }

  return store;
}

// Navigation store with URL hash persistence - survives dev server reloads
export const activeView = createNavigationStore('chat');

export type DashboardSection = 'overview' | 'tasks' | 'sleep' | 'agent-catalog' | 'trigger-manager';
export type SystemSection = 'chat' | 'settings' | 'backend' | 'security' | 'network' | 'storage' | 'addons' | 'agent-catalog' | 'trigger-manager';

export type AgencySection = 'desires' | 'operator';
export const agencySection = writable<AgencySection>('desires');

export const dashboardSection = writable<DashboardSection>('overview');
export const systemSection = writable<SystemSection>('settings');

export function openTriggerManagerDashboard(): void {
  dashboardSection.set('trigger-manager');
  activeView.set('dashboard');
}

export function openTriggerManagerSettings(): void {
  systemSection.set('trigger-manager');
  activeView.set('system');
}

export function openAgentCatalogDashboard(): void {
  dashboardSection.set('agent-catalog');
  activeView.set('dashboard');
}

export function openAgentCatalogSettings(): void {
  systemSection.set('agent-catalog');
  activeView.set('system');
}

// ChatLayout owns { data, error, receivedAt }; AuthGate clears it on session changes.
export const statusStore = writable<any>(null);
export const statusRefreshTrigger = writable<number>(0); // Increment to trigger refresh

// Derived persona name from status store (for chat cards)
export const personaNameStore = derived(
  statusStore,
  ($status) => $status?.data?.identity?.name || 'Ainekio OS'
);

// AuthGate publishes the verified session; mounted components consume it.
export interface CurrentUser {
  id: string;
  username: string;
  role: 'owner' | 'standard' | 'guest' | 'anonymous';
  metadata?: {
    displayName?: string;
    sourceProfile?: string;
    activeProfile?: string;
  };
}
export const currentUserStore = writable<CurrentUser | null>(null);
export const userDisplayNameStore = derived(currentUserStore, user =>
  user?.role === 'anonymous' && user.metadata?.sourceProfile
    ? `Guest: ${user.metadata.sourceProfile}`
    : user?.metadata?.displayName || user?.username || 'Anonymous'
);

// YOLO mode store - shared between components
export const yoloModeStore = writable<boolean>(false);

function createNodeEditorModeStore() {
  const globalKey = '__MH_NODE_EDITOR_MODE_STORE__';

  if (typeof window !== 'undefined' && (window as any)[globalKey]) {
    return (window as any)[globalKey];
  }

  const store = writable<boolean>(
    typeof window !== 'undefined' && isGraphEditorLocation(window.location.href),
  );

  if (typeof window !== 'undefined') {
    let syncingFromHistory = false;

    store.subscribe(enabled => {
      if (syncingFromHistory) return;
      const nextUrl = graphEditorLocation(window.location.href, enabled);
      if (nextUrl !== window.location.href) {
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    });

    window.addEventListener('popstate', () => {
      syncingFromHistory = true;
      store.set(isGraphEditorLocation(window.location.href));
      syncingFromHistory = false;
    });

    (window as any)[globalKey] = store;
  }

  return store;
}

// The editor workspace is URL-scoped so separate tabs can independently show Chat and Graph Editor.
export const nodeEditorMode = createNodeEditorModeStore();

export function graphEditorHref(): string {
  if (typeof window === 'undefined') return `?workspace=${GRAPH_EDITOR_WORKSPACE}`;
  return graphEditorLocation(window.location.href, true);
}

export type RightSidebarTab = 'queue' | 'monitor' | 'servers' | 'terminal';
type RightSidebarNavigation = {
  open: Writable<boolean>;
  tab: Writable<RightSidebarTab>;
  section: Writable<'body-connection' | null>;
};

function createRightSidebarNavigation(): RightSidebarNavigation {
  const globalKey = '__MH_RIGHT_SIDEBAR_STORES__';
  if (typeof window !== 'undefined' && (window as any)[globalKey]) {
    return (window as any)[globalKey];
  }
  function locationSelection(): { tab: RightSidebarTab | null; section: 'body-connection' | null } {
    const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.hash.slice(1));
    const value = params.get('sidebar');
    const tab: RightSidebarTab | null =
      value === 'queue' || value === 'monitor' || value === 'servers' || value === 'terminal'
        ? value
        : null;
    const section = tab === 'monitor' && params.get('section') === 'body-connection' ? 'body-connection' : null;
    return { tab, section };
  }

  let savedOpen = false;
  let savedTab: RightSidebarTab = 'queue';
  if (typeof localStorage !== 'undefined') {
    try {
      savedOpen = localStorage.getItem('rightSidebarOpen') === 'true';
      const value = localStorage.getItem('mh_right_sidebar_tab');
      if (value === 'queue' || value === 'monitor' || value === 'servers' || value === 'terminal') savedTab = value;
    } catch {}
  }
  const initial = locationSelection();
  const open = writable(initial.tab !== null || savedOpen);
  const tab = writable<RightSidebarTab>(initial.tab ?? savedTab);
  const section = writable<'body-connection' | null>(initial.section);

  if (typeof window !== 'undefined') {
    let syncingFromHistory = false;
    let preferenceReady = false;
    derived([open, tab, section], values => values).subscribe(([visible, selected, target]) => {
      if (preferenceReady) {
        try {
          localStorage.setItem('rightSidebarOpen', String(visible));
          localStorage.setItem('mh_right_sidebar_tab', selected);
        } catch {}
      }
      preferenceReady = true;
      if (syncingFromHistory) return;
      const params = new URLSearchParams(window.location.hash.slice(1));
      if (visible) params.set('sidebar', selected); else params.delete('sidebar');
      if (visible && selected === 'monitor' && target) params.set('section', target); else params.delete('section');
      const hash = `#${params.toString()}`;
      if (window.location.hash !== hash) history.replaceState(history.state, '', hash);
    });
    window.addEventListener('hashchange', () => {
      const selected = locationSelection();
      syncingFromHistory = true;
      if (selected.tab) tab.set(selected.tab);
      section.set(selected.section);
      open.set(selected.tab !== null);
      syncingFromHistory = false;
    });
  }
  const state = { open, tab, section };
  if (typeof window !== 'undefined') (window as any)[globalKey] = state;
  return state;
}

// One navigation owner for the sidebar's URL, saved preferences and mounted view.
export const { open: rightSidebarOpen, tab: rightSidebarTab, section: rightSidebarSection } = createRightSidebarNavigation();

// Load YOLO mode from localStorage on init
if (typeof localStorage !== 'undefined') {
  try {
    const prefs = localStorage.getItem('chatPrefs');
    if (prefs) {
      const parsed = JSON.parse(prefs);
      if (typeof parsed.yoloMode === 'boolean') {
        yoloModeStore.set(parsed.yoloMode);
      }
    }
  } catch {}
}
