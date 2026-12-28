import * as ContextMenu from '@radix-ui/react-context-menu';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useRef } from 'react';
import type { AppTarget, DocumentDescriptor } from '../types';
import { AnnotateToggle } from './AnnotationLayer';
import { ChevronRightIcon, CloseIcon, FolderIcon, PlusIcon, RefreshIcon } from './AtlasIcons';

interface TabStripProps {
  tabs: DocumentDescriptor[];
  closedTabs: DocumentDescriptor[];
  activeTabId: string | null;
  openWithApps: AppTarget[];
  openWithSupported: boolean;
  annotating: boolean;
  canAnnotate: boolean;
  onToggleAnnotate: () => void;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseAll: () => void;
  onReorder: (tabId: string, toIndex: number) => void;
  onReopenClosed: (tabId: string) => void;
  onReload: (tabId: string) => void;
  onPickLocalFile: () => void;
  onRequestOpenWithList: (tabId: string) => void;
  onFileAction: (tabId: string, type: 'reveal' | 'open_default' | 'open_with', targetId?: string) => void;
}

export function TabStrip({
  tabs,
  closedTabs,
  activeTabId,
  openWithApps,
  openWithSupported,
  annotating,
  canAnnotate,
  onToggleAnnotate,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseAll,
  onReorder,
  onReopenClosed,
  onReload,
  onPickLocalFile,
  onRequestOpenWithList,
  onFileAction,
}: TabStripProps) {
  const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const focusTabByIndex = (nextIdx: number) => {
    const nextTab = tabs[nextIdx];
    if (!nextTab) return;
    onActivate(nextTab.id);
    window.requestAnimationFrame(() => {
      tabRefs.current.get(nextTab.id)?.focus();
    });
  };

  return (
    <header className="caliper-topbar">
      <nav className="caliper-tabstrip" aria-label="Open 3D models" role="tablist">
      {tabs.map((tab, index) => {
        const active = tab.id === activeTabId;
        const hasDiskPath = Boolean(tab.path && !tab.localBytes);
        return (
          <ContextMenu.Root
            key={tab.id}
            onOpenChange={(open) => {
              if (open && hasDiskPath) onRequestOpenWithList(tab.id);
            }}
          >
            <ContextMenu.Trigger asChild>
              <div
                ref={(el) => {
                  if (el) tabRefs.current.set(tab.id, el);
                  else tabRefs.current.delete(tab.id);
                }}
                role="tab"
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                className="caliper-tab"
                data-active={active ? 'true' : 'false'}
                title={tab.path || tab.label}
                draggable
                onClick={() => onActivate(tab.id)}
                onKeyDown={(ev) => {
                  if (ev.key === 'ArrowRight') {
                    ev.preventDefault();
                    focusTabByIndex((index + 1) % tabs.length);
                  } else if (ev.key === 'ArrowLeft') {
                    ev.preventDefault();
                    focusTabByIndex((index - 1 + tabs.length) % tabs.length);
                  } else if (ev.key === 'Home') {
                    ev.preventDefault();
                    focusTabByIndex(0);
                  } else if (ev.key === 'End') {
                    ev.preventDefault();
                    focusTabByIndex(tabs.length - 1);
                  }
                }}
                onDragStart={(ev) => {
                  ev.dataTransfer.setData('application/x-caliper-tab', tab.id);
                  ev.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(ev) => {
                  if (ev.dataTransfer.types.includes('application/x-caliper-tab')) {
                    ev.preventDefault();
                  }
                }}
                onDrop={(ev) => {
                  const dragged = ev.dataTransfer.getData('application/x-caliper-tab');
                  if (dragged && dragged !== tab.id) {
                    ev.preventDefault();
                    onReorder(dragged, index);
                  }
                }}
              >
                <span className="caliper-tab-label">{tab.label}</span>
                <button
                  type="button"
                  className="caliper-tab-close"
                  aria-label={`Close ${tab.label}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onClose(tab.id);
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
              <ContextMenu.Content className="caliper-menu-content">
                {hasDiskPath ? (
                  <>
                    <ContextMenu.Item className="caliper-menu-item" onSelect={() => onReload(tab.id)}>
                      <RefreshIcon size={13} />
                      Reload from disk
                    </ContextMenu.Item>
                    {openWithSupported ? (
                      <>
                        <ContextMenu.Item className="caliper-menu-item" onSelect={() => onFileAction(tab.id, 'reveal')}>
                          <FolderIcon size={13} />
                          Reveal in Finder
                        </ContextMenu.Item>
                        <ContextMenu.Item className="caliper-menu-item" onSelect={() => onFileAction(tab.id, 'open_default')}>
                          Open Default
                        </ContextMenu.Item>
                        {openWithApps.length > 0 ? (
                          <ContextMenu.Sub>
                            <ContextMenu.SubTrigger className="caliper-menu-item" style={{ justifyContent: 'space-between' }}>
                              <span>Open With</span>
                              <ChevronRightIcon size={13} />
                            </ContextMenu.SubTrigger>
                            <ContextMenu.Portal>
                              <ContextMenu.SubContent className="caliper-menu-content">
                                {openWithApps.map((app) => (
                                  <ContextMenu.Item
                                    key={app.id}
                                    className="caliper-menu-item"
                                    onSelect={() => onFileAction(tab.id, 'open_with', app.id)}
                                  >
                                    {app.iconUrl ? (
                                      <img src={app.iconUrl} alt="" width={16} height={16} style={{ borderRadius: 3 }} />
                                    ) : null}
                                    <span>{app.name}</span>
                                  </ContextMenu.Item>
                                ))}
                              </ContextMenu.SubContent>
                            </ContextMenu.Portal>
                          </ContextMenu.Sub>
                        ) : null}
                      </>
                    ) : null}
                    <ContextMenu.Separator className="caliper-menu-sep" />
                  </>
                ) : null}
                <ContextMenu.Item className="caliper-menu-item" onSelect={() => onClose(tab.id)}>
                  Close Tab
                </ContextMenu.Item>
                <ContextMenu.Item
                  className="caliper-menu-item"
                  disabled={tabs.length < 2}
                  onSelect={() => onCloseOthers(tab.id)}
                >
                  Close Other Tabs
                </ContextMenu.Item>
                <ContextMenu.Item className="caliper-menu-item" onSelect={onCloseAll}>
                  Close All Tabs
                </ContextMenu.Item>
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        );
      })}

      <button
        type="button"
        className="caliper-icon-btn"
        aria-label="Open 3D file"
        title="Open 3D file"
        onClick={onPickLocalFile}
        style={{ marginLeft: 2, flexShrink: 0 }}
      >
        <PlusIcon size={14} />
      </button>

      {closedTabs.length > 0 ? (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              className="caliper-icon-btn"
              aria-label="Reopen closed tab"
              title="Reopen closed tab"
              style={{ flexShrink: 0 }}
            >
              <RefreshIcon size={13} />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="caliper-menu-content" align="start" sideOffset={4}>
              {closedTabs.map((tab) => (
                <DropdownMenu.Item
                  key={tab.id}
                  className="caliper-menu-item"
                  onSelect={() => onReopenClosed(tab.id)}
                >
                  {tab.label}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      ) : null}
      </nav>
      <div className="caliper-topbar-actions">
        <AnnotateToggle
          active={annotating}
          compact={tabs.length >= 6}
          disabled={!canAnnotate}
          onToggle={onToggleAnnotate}
        />
      </div>
    </header>
  );
}
