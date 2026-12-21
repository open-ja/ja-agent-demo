import { useEffect, useState } from 'react';
import { StudioProvider } from './store/StudioProvider';
import { SessionSidebar } from './components/layout/SessionSidebar';
import { ChatWorkspace } from './components/chat/ChatWorkspace';
import { InspectorPanel } from './components/inspector/InspectorPanel';
import type { InspectorTab } from './types';
import { cn, storageGet, storageSet } from './lib/utils';

/** Application shell coordinates responsive drawers without coupling them to server state. */
function StudioShell() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => storageGet('ja-studio-sidebar-collapsed') === 'true');
  const [desktopSidebar, setDesktopSidebar] = useState(() => window.innerWidth >= 1024);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth >= 1280);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('tree');

  useEffect(() => storageSet('ja-studio-sidebar-collapsed', String(sidebarCollapsed)), [sidebarCollapsed]);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const onChange = (): void => setDesktopSidebar(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 1279px)');
    const onChange = (): void => {
      if (media.matches) {
        setMobileSidebarOpen(false);
        setInspectorOpen(false);
      }
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  // Escape closes the mobile sidebar drawer unless a modal already consumed the key.
  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      setMobileSidebarOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileSidebarOpen]);

  function openInspector(tab: InspectorTab): void {
    if (inspectorOpen && inspectorTab === tab) setInspectorOpen(false);
    else {
      setInspectorTab(tab);
      setInspectorOpen(true);
    }
  }

  function openSettings(): void {
    setInspectorTab('settings');
    setInspectorOpen(true);
    setMobileSidebarOpen(false);
  }

  const railCollapsed = sidebarCollapsed && desktopSidebar;

  return (
    <div className="relative flex h-dvh w-full overflow-hidden bg-canvas text-ink">
      {mobileSidebarOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[2px] lg:hidden"
          onClick={() => setMobileSidebarOpen(false)}
          aria-label="关闭会话栏遮罩"
        />
      )}
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-50 w-[286px] shrink-0 border-r border-line/80 bg-sidebar transition-[width,transform] duration-300 ease-studio lg:relative lg:translate-x-0',
          railCollapsed ? 'lg:w-[76px]' : 'lg:w-[286px]',
          mobileSidebarOpen ? 'translate-x-0 shadow-float' : '-translate-x-full',
        )}
        aria-label="会话导航"
      >
        <SessionSidebar
          collapsed={railCollapsed}
          onToggleCollapsed={() => setSidebarCollapsed((current) => !current)}
          onCloseMobile={() => setMobileSidebarOpen(false)}
          onOpenSettings={openSettings}
        />
      </aside>

      <ChatWorkspace
        inspectorOpen={inspectorOpen}
        inspectorTab={inspectorTab}
        onOpenInspector={openInspector}
        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
      />

      {inspectorOpen && (
        <>
          <button
            type="button"
            className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[2px] xl:hidden"
            onClick={() => setInspectorOpen(false)}
            aria-label="关闭检查器遮罩"
          />
          <aside
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[400px] animate-drawer-in border-l border-line/80 bg-sidebar shadow-float xl:relative xl:z-auto xl:w-[380px] xl:max-w-none xl:animate-none xl:shadow-none"
            aria-label="Agent 检查器"
          >
            <InspectorPanel tab={inspectorTab} onTabChange={setInspectorTab} onClose={() => setInspectorOpen(false)} />
          </aside>
        </>
      )}
    </div>
  );
}

export default function App() {
  return (
    <StudioProvider>
      <StudioShell />
    </StudioProvider>
  );
}
