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
  contributes: {
    commands: CommandContribution[];
    menus: {
      'view/item/context': MenuContribution[];
      commandPalette: MenuContribution[];
    };
  };
}

const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PackageManifest;

describe('extension manifest (package.json)', () => {
  it('contributes the Reveal Workdir in Explorer View command', () => {
    const command = manifest.contributes.commands.find(
      (entry) => entry.command === 'persistentTerminals.revealCwd',
    );
    expect(command).toBeDefined();
    expect(command?.title).toBe('Reveal Workdir in Explorer View');
    expect(command?.category).toBe('Persistent Terminals');
    expect(command?.icon).toBe('$(folder-opened)');
  });

  it('adds the command to the session item context menu for attached and detached sessions', () => {
    const entries = manifest.contributes.menus['view/item/context'].filter(
      (entry) => entry.command === 'persistentTerminals.revealCwd',
    );
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry?.group).toBe('2_edit@4');
    expect(entry?.when).toContain('view == persistentTerminals.sessionsView');
    expect(entry?.when).toContain('viewItem == sessionAttached');
    expect(entry?.when).toContain('viewItem == sessionDetached');
  });

  it('places the context-menu entry directly after Copy Working Directory', () => {
    const entries = manifest.contributes.menus['view/item/context'];
    const copyIndex = entries.findIndex((entry) => entry.command === 'persistentTerminals.copyCwd');
    const revealIndex = entries.findIndex(
      (entry) => entry.command === 'persistentTerminals.revealCwd',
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
});
