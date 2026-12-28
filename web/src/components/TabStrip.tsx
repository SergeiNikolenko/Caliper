import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import type { AppTarget, DocumentDescriptor } from '../types';
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, CubeIcon, ExternalLinkIcon, FolderIcon, PlusIcon, RefreshIcon } from './AtlasIcons';

interface DocumentSwitcherProps {
  tabs: DocumentDescriptor[];
  closedTabs: DocumentDescriptor[];
  activeTabId: string | null;
  openWithApps: AppTarget[];
  openWithSupported: boolean;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseAll: () => void;
  onReopenClosed: (tabId: string) => void;
  onReload: (tabId: string) => void;
  onPickLocalFile: () => void;
  onRequestOpenWithList: (tabId: string) => void;
  onFileAction: (tabId: string, type: 'reveal' | 'open_default' | 'open_with', targetId?: string) => void;
}

export function DocumentSwitcher({
  tabs,
  closedTabs,
  activeTabId,
  openWithApps,
  openWithSupported,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseAll,
  onReopenClosed,
  onReload,
  onPickLocalFile,
  onRequestOpenWithList,
  onFileAction,
}: DocumentSwitcherProps) {
  const activeIdx = Math.max(0, tabs.findIndex((t) => t.id === activeTabId));
  const activeTab = tabs[activeIdx] || tabs[0];
  if (!activeTab) return null;
  const hasDiskPath = Boolean(activeTab.path && !activeTab.localBytes);

  return (
    <DropdownMenu.Root
      onOpenChange={(open) => {
        if (open && hasDiskPath) onRequestOpenWithList(activeTab.id);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button type="button" className="caliper-doc-pill" title={activeTab.path || activeTab.label}>
          <CubeIcon size={15} />
          <span className="caliper-doc-pill-label">{activeTab.label}</span>
          <span className="caliper-doc-pill-count tabular">{activeIdx + 1}/{tabs.length}</span>
          <ChevronDownIcon size={13} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="caliper-menu-content caliper-doc-menu" align="start" sideOffset={6}>
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            return (
              <DropdownMenu.Item
                key={tab.id}
                className="caliper-menu-item caliper-doc-menu-row"
                onSelect={() => onActivate(tab.id)}
              >
                <span className="caliper-doc-menu-check" aria-hidden="true">
                  {isActive ? <CheckIcon size={13} /> : null}
                </span>
                <span className="caliper-doc-menu-name" title={tab.path || tab.label}>{tab.label}</span>
                <button
                  type="button"
                  className="caliper-doc-menu-close"
                  aria-label={`Close ${tab.label}`}
                  onClick={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    onClose(tab.id);
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </DropdownMenu.Item>
            );
          })}
          <DropdownMenu.Separator className="caliper-menu-sep" />
          {hasDiskPath ? (
            <>
              <DropdownMenu.Item className="caliper-menu-item" onSelect={() => onReload(activeTab.id)}>
                <RefreshIcon size={13} />
                <span>Reload from disk</span>
              </DropdownMenu.Item>
              {openWithSupported ? (
                <>
                  <DropdownMenu.Item className="caliper-menu-item" onSelect={() => onFileAction(activeTab.id, 'reveal')}>
                    <FolderIcon size={13} />
                    <span>Reveal in Finder</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className="caliper-menu-item" onSelect={() => onFileAction(activeTab.id, 'open_default')}>
                    <ExternalLinkIcon size={13} />
                    <span>Open Default</span>
                  </DropdownMenu.Item>
                  {openWithApps.length > 0 ? (
                    <DropdownMenu.Sub>
                      <DropdownMenu.SubTrigger className="caliper-menu-item" style={{ justifyContent: 'space-between' }}>
                        <span>Open With</span>
                        <ChevronRightIcon size={13} />
                      </DropdownMenu.SubTrigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.SubContent className="caliper-menu-content">
                          {openWithApps.map((app) => (
                            <DropdownMenu.Item
                              key={app.id}
                              className="caliper-menu-item"
                              onSelect={() => onFileAction(activeTab.id, 'open_with', app.id)}
                            >
                              {app.iconUrl ? (
                                <img src={app.iconUrl} alt="" width={16} height={16} style={{ borderRadius: 3 }} />
                              ) : null}
                              <span>{app.name}</span>
                            </DropdownMenu.Item>
                          ))}
                        </DropdownMenu.SubContent>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Sub>
                  ) : null}
                </>
              ) : null}
              <DropdownMenu.Separator className="caliper-menu-sep" />
            </>
          ) : null}
          <DropdownMenu.Item className="caliper-menu-item" onSelect={onPickLocalFile}>
            <PlusIcon size={13} />
            <span>Open 3D file…</span>
          </DropdownMenu.Item>
          {closedTabs.length > 0 ? (
            <DropdownMenu.Sub>
              <DropdownMenu.SubTrigger className="caliper-menu-item" style={{ justifyContent: 'space-between' }}>
                <span>Reopen closed</span>
                <ChevronRightIcon size={13} />
              </DropdownMenu.SubTrigger>
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent className="caliper-menu-content">
                  {closedTabs.map((tab) => (
                    <DropdownMenu.Item
                      key={tab.id}
                      className="caliper-menu-item"
                      onSelect={() => onReopenClosed(tab.id)}
                    >
                      {tab.label}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            </DropdownMenu.Sub>
          ) : null}
          <DropdownMenu.Separator className="caliper-menu-sep" />
          <DropdownMenu.Item className="caliper-menu-item" onSelect={() => onCloseOthers(activeTab.id)}>
            <span>Close Other Models</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item className="caliper-menu-item" onSelect={onCloseAll}>
            <span>Close All</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
