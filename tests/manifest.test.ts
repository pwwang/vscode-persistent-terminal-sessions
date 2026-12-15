import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface CommandContribution {
  command: string;
  title?: string;
  category?: string;
  icon?: string;
}

interface MenuContribution {
  command: string;
  when?: string;
  group?: string;
}

interface PackageManifest {
  name: string;
  displayName: string;
  publisher: string;
  repository?: { url?: string };
  icon?: string;
  activationEvents: string[];
  contributes: {
    viewsContainers: {
      activitybar: Array<{ id: string; title?: string; icon: string }>;
    };
    views: Record<string, Array<{ id: string; name?: string; contextualTitle?: string; icon?: string }>>;
    viewsWelcome: Array<{ view: string; contents?: string }>;
    commands: CommandContribution[];
    menus: {
      'view/title': MenuContribution[];
      'view/item/context': MenuContribution[];
      commandPalette: MenuContribution[];
    };
  };
}

const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
const manifestText = fs.readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(manifestText) as PackageManifest;
const mediaPath = (file: string) => fileURLToPath(new URL(`../media/${file}`, import.meta.url));

describe('extension manifest (package.json)', () => {
  it('contributes the Reveal Workdir in Explorer View command', () => {
    const command = manifest.contributes.commands.find(
      (entry) => entry.command === 'persistentTerminals.revealCwd',
    );
    expect(command).toBeDefined();
    expect(command?.title).toBe('Reveal Workdir in Explorer View');
    expect(command?.category).toBe('Persistent Terminal Sessions');
    expect(command?.icon).toBe('$(folder-active)');
  });

  it('uses a unique display name for every command category', () => {
    expect(manifest.displayName).toBe('Persistent Terminal Sessions');
    const categories = manifest.contributes.commands
      .map((command) => command.category)
      .filter((category): category is string => category !== undefined);
    expect(categories.length).toBeGreaterThan(0);
    for (const category of categories) {
      expect(category).toBe('Persistent Terminal Sessions');
    }
  });

  it('points repository metadata at the renamed GitHub repository', () => {
    expect(manifest.repository?.url?.endsWith('vscode-persistent-terminal-sessions.git')).toBe(true);
  });

  it('adds the command to the session item context menu for attached and detached sessions', () => {
    const entries = manifest.contributes.menus['view/item/context'].filter(
      (entry) => entry.command === 'persistentTerminals.revealCwd' && entry.group === '2_edit@4',
    );
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry?.when).toContain('view == pwwang.persistent-terminal-sessions.sessionsView');
    expect(entry?.when).toContain('viewItem == sessionAttached');
    expect(entry?.when).toContain('viewItem == sessionDetached');
  });

  it('adds inline Reveal Workdir actions for attached and detached sessions at inline@2', () => {
    const inline = manifest.contributes.menus['view/item/context'].filter(
      (entry) => entry.command === 'persistentTerminals.revealCwd' && entry.group?.startsWith('inline'),
    );
    expect(inline).toHaveLength(2);
    for (const entry of inline) {
      expect(entry.group).toBe('inline@2');
      expect(entry.when).toContain('view == pwwang.persistent-terminal-sessions.sessionsView');
    }
    const whens = inline.map((entry) => entry.when ?? '');
    expect(whens.some((when) => when.includes('viewItem == sessionAttached'))).toBe(true);
    expect(whens.some((when) => when.includes('viewItem == sessionDetached'))).toBe(true);
  });

  it('orders inline session actions as attach/detach, reveal, rename, kill', () => {
    const inline = manifest.contributes.menus['view/item/context'].filter(
      (entry) => entry.group?.startsWith('inline'),
    );
    const groupFor = (command: string) => inline.filter((entry) => entry.command === command).map((entry) => entry.group);
    expect(groupFor('persistentTerminals.detachSession')).toEqual(['inline@1']);
    expect(groupFor('persistentTerminals.attachSession')).toEqual(['inline@1']);
    expect(groupFor('persistentTerminals.revealCwd')).toEqual(['inline@2', 'inline@2']);
    expect(groupFor('persistentTerminals.renameSession')).toEqual(['inline@3']);
    expect(groupFor('persistentTerminals.killSession')).toEqual(['inline@4']);
  });

  it('places the context-menu entry directly after Copy Working Directory', () => {
    const entries = manifest.contributes.menus['view/item/context'];
    const copyIndex = entries.findIndex(
      (entry) => entry.command === 'persistentTerminals.copyCwd' && entry.group === '2_edit@3',
    );
    const revealIndex = entries.findIndex(
      (entry) => entry.command === 'persistentTerminals.revealCwd' && entry.group === '2_edit@4',
    );
    expect(copyIndex).toBeGreaterThanOrEqual(0);
    expect(revealIndex).toBe(copyIndex + 1);
  });

  it('hides the command from the Command Palette', () => {
    const entries = manifest.contributes.menus.commandPalette.filter(
      (entry) => entry.command === 'persistentTerminals.revealCwd',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.when).toBe('false');
  });

  it('declares a 128x128 PNG extension icon with matching vector source', () => {
    expect(manifest.icon).toBe('media/icon.png');
    const png = fs.readFileSync(mediaPath('icon.png'));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(128);
    expect(png.readUInt32BE(20)).toBe(128);
    const svg = fs.readFileSync(mediaPath('extension-icon.svg'), 'utf8');
    expect(svg).toContain('viewBox="0 0 128 128"');
  });

  it('keeps the Activity Bar icon untouched and referenced by the view container', () => {
    const container = manifest.contributes.viewsContainers.activitybar.find(
      (entry) => entry.id === 'persistentTerminals',
    );
    expect(container?.icon).toBe('media/icon.svg');
    expect(fs.existsSync(mediaPath('icon.svg'))).toBe(true);
  });

  it('declares a view icon pointing at an existing file on disk', () => {
    const view = manifest.contributes.views['persistentTerminals']?.[0];
    expect(view).toBeDefined();
    expect(typeof view?.icon).toBe('string');
    expect(view?.icon?.trim().length).toBeGreaterThan(0);
    const iconFile = fileURLToPath(new URL(`../${view?.icon}`, import.meta.url));
    expect(fs.existsSync(iconFile)).toBe(true);
  });

  it('declares only the onStartupFinished activation event (view and terminal profile events are implicit)', () => {
    expect(manifest.activationEvents).toEqual(['onStartupFinished']);
    expect(manifestText).not.toContain('onView:');
    expect(manifestText).not.toContain('onTerminalProfile:');
  });

  it('namespaces the sessions view id with the extension identifier and matches viewsWelcome', () => {
    const views = manifest.contributes.views['persistentTerminals'] ?? [];
    expect(views).toHaveLength(1);
    const view = views[0];
    expect(manifest.name).toBe('persistent-terminal-sessions');
    expect(view?.id).toBe('pwwang.persistent-terminal-sessions.sessionsView');
    expect(view?.id).toBe(`${manifest.publisher}.${manifest.name}.sessionsView`);
    expect(view?.id.startsWith(`${manifest.publisher}.${manifest.name}.`)).toBe(true);
    expect(manifest.contributes.viewsWelcome).toHaveLength(1);
    expect(manifest.contributes.viewsWelcome[0]?.view).toBe(view?.id);
  });

  it('references the namespaced view id in every view-related when clause and nowhere uses the legacy id', () => {
    const entries = [
      ...manifest.contributes.menus['view/title'],
      ...manifest.contributes.menus['view/item/context'],
    ].filter((entry) => entry.when?.includes('view =='));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.when).toContain('view == pwwang.persistent-terminal-sessions.sessionsView');
    }
    expect(manifestText).not.toContain(['persistentTerminals', 'sessionsView'].join('.'));
    expect(manifestText).not.toContain('pwwang.persistent-terminals.');
  });
});
