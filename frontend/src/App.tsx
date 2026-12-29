import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { StudioProvider } from './store/StudioProvider';
import { SessionSidebar } from './components/layout/SessionSidebar';
import { ChatWorkspace } from './components/chat/ChatWorkspace';
import { InspectorPanel } from './components/inspector/InspectorPanel';
import type { InspectorTab } from './types';
import { cn, storageGet, storageSet } from './lib/utils';
import { useFocusTrap } from './components/ui/useFocusTrap';
import { useOverlay } from './components/ui/useOverlay';

const DigitalHumanWorkspace = lazy(() => import('./voice/components/DigitalHumanWorkspace'));

type WorkspaceMode = 'chat' | 'voice';

interface StudioShellProps {
  hidden: boolean;
  onOpenVoiceMode: () => void;
}

/** Application shell coordinates responsive drawers without coupling them to server state. */
function StudioShell({ hidden, onOpenVoiceMode }: StudioShellProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => storageGet('ja-studio-sidebar-collapsed') === 'true');
  const [desktopSidebar, setDesktopSidebar] = useState(() => window.innerWidth >= 1024);
  const [desktopInspector, setDesktopInspector] = useState(() => window.innerWidth >= 1280);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth >= 1280);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('tree');
  const sidebarRef = useRef<HTMLElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);

  useEffect(() => storageSet('ja-studio-sidebar-collapsed', String(sidebarCollapsed)), [sidebarCollapsed]);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const onChange = (): void => setDesktopSidebar(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1280px)');
    const onChange = (): void => {
      setDesktopInspector(media.matches);
      if (!media.matches) {
        setMobileSidebarOpen(false);
        setInspectorOpen(false);
      }
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  // Dismiss transient overlays when entering voice mode so hidden drawers never leak
  // Escape handlers or focus traps over the active Digital Human workspace.
  useEffect(() => {
    if (!hidden) return;
    setMobileSidebarOpen(false);
    if (!desktopInspector) {
      setInspectorOpen(false);
    }
  }, [hidden, desktopInspector]);

  const mobileSidebarOverlayActive = !hidden && mobileSidebarOpen && !desktopSidebar;
  const mobileInspectorOverlayActive = !hidden && inspectorOpen && !desktopInspector;

  // Register floating mobile drawers on the shared LIFO overlay stack so Escape always
  // dismisses only the topmost drawer and never falls through to cancel an active run.
  const mobileSidebarOverlayId = useOverlay(mobileSidebarOverlayActive, () => setMobileSidebarOpen(false));
  const mobileInspectorOverlayId = useOverlay(mobileInspectorOverlayActive, () => setInspectorOpen(false));
  useFocusTrap(mobileSidebarOverlayActive, sidebarRef, mobileSidebarOverlayId);
  useFocusTrap(mobileInspectorOverlayActive, inspectorRef, mobileInspectorOverlayId);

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
    <div
      aria-hidden={hidden || undefined}
      className={cn('relative flex h-dvh w-full overflow-hidden bg-canvas text-ink', hidden && 'hidden')}
    >
      {mobileSidebarOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[2px] lg:hidden"
          onClick={() => setMobileSidebarOpen(false)}
          aria-label="关闭会话栏遮罩"
        />
      )}
      <aside
        ref={sidebarRef}
        role={mobileSidebarOverlayActive ? 'dialog' : undefined}
        aria-modal={mobileSidebarOverlayActive ? 'true' : undefined}
        tabIndex={mobileSidebarOverlayActive ? -1 : undefined}
        inert={!desktopSidebar && !mobileSidebarOpen}
        aria-hidden={!desktopSidebar && !mobileSidebarOpen}
        className={cn(
          'fixed inset-y-0 left-0 z-50 w-[286px] shrink-0 border-r border-line/80 bg-sidebar transition-[width,transform] duration-300 ease-studio focus:outline-none lg:relative lg:translate-x-0',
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
          onOpenVoiceMode={() => {
            setMobileSidebarOpen(false);
            onOpenVoiceMode();
          }}
        />
      </aside>

      <ChatWorkspace
        active={!hidden}
        inspectorOpen={inspectorOpen}
        inspectorTab={inspectorTab}
        onOpenInspector={openInspector}
        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        onOpenVoiceMode={onOpenVoiceMode}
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
            ref={inspectorRef}
            role={mobileInspectorOverlayActive ? 'dialog' : undefined}
            aria-modal={mobileInspectorOverlayActive ? 'true' : undefined}
            tabIndex={mobileInspectorOverlayActive ? -1 : undefined}
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[400px] animate-drawer-in border-l border-line/80 bg-sidebar shadow-float focus:outline-none xl:relative xl:z-auto xl:w-[380px] xl:max-w-none xl:animate-none xl:shadow-none"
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
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('chat');

  return (
    <StudioProvider>
      <StudioShell
        hidden={workspaceMode === 'voice'}
        onOpenVoiceMode={() => setWorkspaceMode('voice')}
      />
      {workspaceMode === 'voice' && (
        <Suspense
          fallback={(
            <div className="flex h-dvh w-full items-center justify-center gap-3 bg-canvas text-sm text-muted" role="status">
              <LoaderCircle className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
              <span>正在加载数字人语音舞台…</span>
            </div>
          )}
        >
          <DigitalHumanWorkspace onExitVoiceMode={() => setWorkspaceMode('chat')} />
        </Suspense>
      )}
    </StudioProvider>
  );
}
